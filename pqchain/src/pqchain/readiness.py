"""Fail-closed production readiness report. Missing evidence means NOT ready."""
REQUIRED_GATES=("consensus_formally_reviewed","independent_crypto_audit","independent_protocol_audit",
                "p2p_fuzzing_complete","partition_chaos_tests_complete","state_sync_recovery_tested",
                "cross_shard_atomicity_proven","key_custody_hsm_or_threshold","reproducible_builds_and_sbom",
                "bug_bounty_and_incident_response","economic_security_review","mainnet_genesis_review")

def readiness(evidence:dict[str,bool]):
    missing=[name for name in REQUIRED_GATES if evidence.get(name) is not True]
    return {"mainnet_ready":not missing,"status":"READY" if not missing else "BLOCKED",
            "passed":len(REQUIRED_GATES)-len(missing),"required":len(REQUIRED_GATES),"missing":missing}
