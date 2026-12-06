import argparse,json
from .crypto import provider_status,generate_keypair
from .wallet import create_wallet
from .storage import ChainDB
from .chain import Chain
from .readiness import readiness

def main():
 p=argparse.ArgumentParser(prog="pqchain"); sub=p.add_subparsers(dest="cmd",required=True)
 sub.add_parser("status")
 sub.add_parser("readiness")
 w=sub.add_parser("wallet-create"); w.add_argument("path"); w.add_argument("--algorithm",default="ML-DSA-65")
 n=sub.add_parser("init"); n.add_argument("--db",default="pqchain.sqlite3"); n.add_argument("--chain-id",default="pqchain-dev-1")
 args=p.parse_args()
 if args.cmd=="status": print(json.dumps(provider_status(),indent=2))
 elif args.cmd=="readiness": print(json.dumps(readiness({}),indent=2))
 elif args.cmd=="wallet-create":
  import getpass; print(json.dumps(create_wallet(args.path,getpass.getpass("Wallet password (12+ chars): "),args.algorithm),indent=2))
 elif args.cmd=="init":
  db=ChainDB(args.db); Chain(db,args.chain_id); print(json.dumps({"height":db.height(),"tip":db.tip()})); db.close()
if __name__=="__main__": main()
