---
name: infra-gcp-spot
description: Plan and verify an interruptible Linux build or test on an authorized Google Cloud sandbox. Use when local hardware cannot reproduce the workload.
disable-model-invocation: true
triggers:
  - a test needs a real Linux kernel, Docker, Postgres or media runtime
  - a temporary machine must stay within shared compute quota and budget
---

# Run a bounded sandbox job

Begin with the failing command, exact revision and host property it needs.
Check for an existing approved host first. Verify current project, region,
limits, credit eligibility and the repository's sandbox instructions.

## Before provisioning

- Reserve capacity for other teams. Check current usage and queued work.
- Confirm the maximum authorized cost, including disks, traffic and retries.
- Use a dedicated non-production project with no access to production data.
- Prefer the project's isolated launcher. Inspect the proposed name, network,
  service identity, image and resource expiry before any change.
- Use a private connection, drill inputs and no inherited service account.
  Verify an enforced termination deadline. A label alone cannot end a job.

## Run and recover

Record the instance identity, region, start time and owner.
Confirm the checked-out commit and required binaries on that host.
Start with a small smoke check and bound concurrency by observed memory.
Keep durable source and checkpoints outside the temporary machine.
If interrupted, verify prior results and remaining budget before restarting.
Reconcile any completed writes before repeating a step.

## Close the job

Collect the command, exit status, test names and required artifacts.
Verify their integrity and check that sensitive data stayed inside its boundary.
Release only resources created by this job through its documented cleanup path.
Check for retained disks, addresses and snapshots after instance termination.
Separate estimated charges from posted charges and note any remaining resource.

## Done means

The result identifies the exact code and host, any untested behavior, actual
resource state after cleanup and the cost information available from the meter.
