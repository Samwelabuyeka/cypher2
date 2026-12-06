"""Bounded authenticated peer-message protocol and TLS listener primitives.

This is an authenticated transport layer; deployment must provide mutually
authenticated TLS and network-level peer allowlisting. It is not a gossip
mesh or DoS-proof internet-facing service by itself.
"""
from __future__ import annotations
import asyncio, base64, json, ssl, time
from dataclasses import dataclass
from .encoding import canonical_json
from .hashing import digest
from .crypto import sign, verify

MAX_FRAME=1_048_576
MAX_CLOCK_SKEW=120
class PeerProtocolError(ValueError): pass

@dataclass(frozen=True)
class PeerMessage:
    chain_id:str; sender_id:str; sequence:int; timestamp:int; kind:str; payload:dict
    algorithm:str; signature:bytes

    def unsigned(self):
        return {"chain_id":self.chain_id,"sender_id":self.sender_id,"sequence":self.sequence,
                "timestamp":self.timestamp,"kind":self.kind,"payload":self.payload,"algorithm":self.algorithm}

    @classmethod
    def create(cls, *, chain_id,sender_id,sequence,kind,payload,algorithm,private_key_pem,now=None):
        now=int(time.time()) if now is None else now
        if not isinstance(sequence,int) or isinstance(sequence,bool) or sequence<0 or not isinstance(now,int) or isinstance(now,bool) or not kind or len(kind)>64: raise PeerProtocolError("invalid sequence or message kind")
        if len(canonical_json(payload))>MAX_FRAME//2: raise PeerProtocolError("payload too large")
        fields={"chain_id":chain_id,"sender_id":sender_id,"sequence":sequence,"timestamp":now,
                "kind":kind,"payload":payload,"algorithm":algorithm}
        sig=sign(algorithm,private_key_pem,digest("pqchain/p2p/message/v1",canonical_json(fields)))
        return cls(**fields,signature=sig)

    def verify(self, *, chain_id, peer_keys, now=None):
        now=int(time.time()) if now is None else now
        if self.chain_id!=chain_id or self.sender_id not in peer_keys: return False
        if not isinstance(self.sequence,int) or isinstance(self.sequence,bool) or not isinstance(self.timestamp,int) or isinstance(self.timestamp,bool): return False
        if not isinstance(self.kind,str) or not self.kind or len(self.kind)>64 or not isinstance(self.payload,dict): return False
        if abs(now-self.timestamp)>MAX_CLOCK_SKEW or self.sequence<0 or len(canonical_json(self.payload))>MAX_FRAME//2: return False
        algorithm,pub=peer_keys[self.sender_id]
        if algorithm!=self.algorithm: return False
        return verify(algorithm,pub,digest("pqchain/p2p/message/v1",canonical_json(self.unsigned())),self.signature)

    def encode(self): return canonical_json({**self.unsigned(),"signature":base64.b64encode(self.signature).decode()})

    @classmethod
    def decode(cls, raw:bytes):
        if not raw or len(raw)>MAX_FRAME: raise PeerProtocolError("invalid frame size")
        try:
            def no_duplicate_pairs(pairs):
                result={}
                for key,value in pairs:
                    if key in result: raise ValueError("duplicate JSON key")
                    result[key]=value
                return result
            d=json.loads(raw,object_pairs_hook=no_duplicate_pairs)
            if set(d)!={"chain_id","sender_id","sequence","timestamp","kind","payload","algorithm","signature"}: raise ValueError()
            if not isinstance(d["payload"],dict): raise ValueError()
            d["signature"]=base64.b64decode(d["signature"],validate=True)
            return cls(**d)
        except Exception as e: raise PeerProtocolError("malformed peer message") from e

class ReplayGuard:
    """Persistent per-peer sequence journal; use a durable path across restarts."""
    def __init__(self, path=":memory:"):
        import sqlite3
        self.conn=sqlite3.connect(str(path),check_same_thread=False,isolation_level=None)
        self.conn.execute("CREATE TABLE IF NOT EXISTS peer_sequence(sender_id TEXT PRIMARY KEY,last_sequence INTEGER NOT NULL)")
    def accept(self, message:PeerMessage):
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            row=self.conn.execute("SELECT last_sequence FROM peer_sequence WHERE sender_id=?",(message.sender_id,)).fetchone()
            prior=row[0] if row else -1
            if message.sequence<=prior: raise PeerProtocolError("replayed or out-of-order peer message")
            self.conn.execute("INSERT INTO peer_sequence VALUES(?,?) ON CONFLICT(sender_id) DO UPDATE SET last_sequence=excluded.last_sequence",(message.sender_id,message.sequence))
            self.conn.execute("COMMIT")
        except Exception:
            self.conn.execute("ROLLBACK"); raise
    def close(self): self.conn.close()

async def read_frame(reader:asyncio.StreamReader, limit=MAX_FRAME):
    header=await reader.readexactly(4); size=int.from_bytes(header,"big")
    if size<=0 or size>limit: raise PeerProtocolError("frame exceeds configured limit")
    return await reader.readexactly(size)

async def write_frame(writer:asyncio.StreamWriter, payload:bytes, limit=MAX_FRAME):
    if not payload or len(payload)>limit: raise PeerProtocolError("frame exceeds configured limit")
    writer.write(len(payload).to_bytes(4,"big")+payload); await writer.drain()

def mutual_tls_context(certfile,keyfile,cafile, *, server=True):
    if not all((certfile,keyfile,cafile)): raise ValueError("mTLS certificate, key and CA are required")
    ctx=ssl.create_default_context(ssl.Purpose.CLIENT_AUTH if server else ssl.Purpose.SERVER_AUTH,cafile=cafile)
    ctx.load_cert_chain(certfile,keyfile); ctx.verify_mode=ssl.CERT_REQUIRED
    ctx.minimum_version=ssl.TLSVersion.TLSv1_3
    return ctx

class PeerServer:
    """Small asyncio peer RPC server with mTLS, PQ message signatures and replay checks."""
    def __init__(self, *, chain_id, peer_keys, handlers, ssl_context, replay_db_path="pqchain-peers.sqlite3", max_connections=128):
        if ssl_context is None or ssl_context.verify_mode != ssl.CERT_REQUIRED:
            raise ValueError("peer server requires mutual TLS context")
        self.chain_id=chain_id; self.peer_keys=peer_keys; self.handlers=handlers
        self.ssl_context=ssl_context; self.semaphore=asyncio.Semaphore(max_connections)
        self.replay=ReplayGuard(replay_db_path)

    async def _client(self, reader, writer):
        async with self.semaphore:
            try:
                raw=await asyncio.wait_for(read_frame(reader),timeout=10)
                msg=PeerMessage.decode(raw)
                if not msg.verify(chain_id=self.chain_id,peer_keys=self.peer_keys):
                    raise PeerProtocolError("peer authentication failed")
                self.replay.accept(msg)
                handler=self.handlers.get(msg.kind)
                if handler is None: raise PeerProtocolError("unsupported message kind")
                result=handler(msg)
                if asyncio.iscoroutine(result): result=await result
                response=canonical_json({"ok":True,"result":result})
                await write_frame(writer,response)
            except Exception as exc:
                # Avoid returning internal exceptions or stack traces to peers.
                try: await write_frame(writer,canonical_json({"ok":False,"error":type(exc).__name__}))
                except Exception: pass
            finally:
                writer.close()
                try: await writer.wait_closed()
                except Exception: pass

    async def start(self, host="0.0.0.0", port=9443):
        return await asyncio.start_server(self._client,host,port,ssl=self.ssl_context,limit=MAX_FRAME+4)
