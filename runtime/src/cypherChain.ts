/**
 * CypherChain client + Express router.
 *
 * Talks to the local PQChain testnet node (FastAPI, default :8545) which runs the
 * audited post-quantum ledger: ML-DSA-65 signatures verified by OpenSSL 3.5+,
 * SHA3-256 domain-separated hashing, and a >2/3 weighted BFT quorum certificate.
 *
 * HONEST STATUS
 * -------------
 * This is a TESTNET. The underlying package's own readiness command reports
 * 0/12 external mainnet gates. Every response here carries `realValue: false`
 * so no caller can mistake it for a mainnet asset endpoint.
 */
import { Router, type Request, type Response } from "express";

const NODE_URL = process.env.CYPHERCHAIN_URL ?? "http://127.0.0.1:8545";
const NODE_TOKEN = process.env.CYPHER_NODE_TOKEN ?? "";
const TIMEOUT_MS = Number(process.env.CYPHERCHAIN_TIMEOUT_MS ?? 8000);

export interface ChainStatus {
  ok: boolean;
  nodeRunning: boolean;
  url: string;
  realValue: false;
  error?: string;
  health?: any;
  info?: any;
}

async function call(path: string, init: RequestInit = {}): Promise<any> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (NODE_TOKEN) headers.authorization = `Bearer ${NODE_TOKEN}`;
    const res = await fetch(`${NODE_URL}${path}`, {
      ...init,
      headers: { ...headers, ...(init.headers as any) },
      signal: ctl.signal,
    });
    const text = await res.text();
    let body: any;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { raw: text };
    }
    if (!res.ok) {
      const detail = body?.detail ?? body?.error ?? `HTTP ${res.status}`;
      const err = new Error(String(detail)) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

/** Probe the node without throwing, so the UI can show "offline" cleanly. */
export async function chainStatus(): Promise<ChainStatus> {
  const base: ChainStatus = { ok: false, nodeRunning: false, url: NODE_URL, realValue: false };
  try {
    const health = await call("/health");
    let info: any = null;
    try {
      info = await call("/v1/info");
    } catch {
      /* /v1/info is optional for a bare node */
    }
    return { ...base, ok: true, nodeRunning: true, health, info };
  } catch (e: any) {
    return { ...base, error: e?.message ?? "unreachable" };
  }
}

const chainRouter = Router();

/** GET /api/chain/status — is the testnet node up, and what is its head? */
chainRouter.get("/status", async (_req: Request, res: Response) => {
  res.json(await chainStatus());
});

/** GET /api/chain/info — chain id, symbol, validators, readiness. */
chainRouter.get("/info", async (_req: Request, res: Response) => {
  try {
    const [info, readiness] = await Promise.all([
      call("/v1/info"),
      call("/v1/readiness").catch(() => null),
    ]);
    res.json({ ok: true, realValue: false, info, readiness });
  } catch (e: any) {
    res.status(e?.status ?? 503).json({ ok: false, nodeRunning: false, error: e?.message });
  }
});

/** GET /api/chain/validators — the weighted validator set and quorum arithmetic. */
chainRouter.get("/validators", async (_req: Request, res: Response) => {
  try {
    res.json({ ok: true, realValue: false, data: await call("/v1/validators") });
  } catch (e: any) {
    res.status(e?.status ?? 503).json({ ok: false, error: e?.message });
  }
});

/** GET /api/chain/blocks?start=&limit= — recent blocks with real PQ transactions. */
chainRouter.get("/blocks", async (req: Request, res: Response) => {
  try {
    const start = Math.max(0, Number(req.query.start ?? 0) | 0);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 25) | 0));
    res.json({ ok: true, realValue: false, data: await call(`/v1/chain/blocks?start=${start}&limit=${limit}`) });
  } catch (e: any) {
    res.status(e?.status ?? 503).json({ ok: false, error: e?.message });
  }
});

/** GET /api/chain/blocks/:height */
chainRouter.get("/blocks/:height", async (req: Request, res: Response) => {
  const h = Number(req.params.height);
  if (!Number.isInteger(h) || h < 0) return res.status(400).json({ ok: false, error: "invalid height" });
  try {
    res.json({ ok: true, realValue: false, data: await call(`/v1/blocks/${h}`) });
  } catch (e: any) {
    res.status(e?.status ?? 503).json({ ok: false, error: e?.message });
  }
});

/** GET /api/chain/accounts/:address — balance + nonce for a 64-hex PQ address. */
chainRouter.get("/accounts/:address", async (req: Request, res: Response) => {
  const a = String(req.params.address ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(a)) return res.status(400).json({ ok: false, error: "address must be 64 hex chars" });
  try {
    res.json({ ok: true, realValue: false, data: await call(`/v1/accounts/${a}`) });
  } catch (e: any) {
    res.status(e?.status ?? 503).json({ ok: false, error: e?.message });
  }
});

/** GET /api/chain/integrity — re-verifies every stored block hash and Merkle root. */
chainRouter.get("/integrity", async (_req: Request, res: Response) => {
  try {
    res.json({ ok: true, realValue: false, data: await call("/v1/chain/integrity") });
  } catch (e: any) {
    res.status(e?.status ?? 503).json({ ok: false, error: e?.message });
  }
});

/** GET /api/chain/state — supply summary and the largest accounts. */
chainRouter.get("/state", async (_req: Request, res: Response) => {
  try {
    res.json({ ok: true, realValue: false, data: await call("/v1/state") });
  } catch (e: any) {
    res.status(e?.status ?? 503).json({ ok: false, error: e?.message });
  }
});

/**
 * POST /api/chain/faucet — testnet drip.
 * Only forwards to a node that has the faucet explicitly enabled; a mainnet
 * node refuses this route by construction.
 */
chainRouter.post("/faucet", async (req: Request, res: Response) => {
  const address = String(req.body?.address ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(address)) {
    return res.status(400).json({ ok: false, error: "address must be 64 hex chars" });
  }
  try {
    const data = await call("/v1/faucet", { method: "POST", body: JSON.stringify({ address }) });
    res.json({ ok: true, realValue: false, data });
  } catch (e: any) {
    res.status(e?.status ?? 503).json({ ok: false, error: e?.message });
  }
});

/**
 * POST /api/chain/transactions — relay a fully-signed PQ transaction.
 * The node re-verifies the signature and the sender↔public-key binding; this
 * proxy never signs anything and never holds a key.
 */
chainRouter.post("/transactions", async (req: Request, res: Response) => {
  try {
    const data = await call("/v1/transactions", { method: "POST", body: JSON.stringify(req.body ?? {}) });
    res.json({ ok: true, realValue: false, data });
  } catch (e: any) {
    res.status(e?.status ?? 503).json({ ok: false, error: e?.message });
  }
});

export default chainRouter;
export { call as chainCall };
