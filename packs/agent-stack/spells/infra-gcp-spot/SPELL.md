---
name: infra-gcp-spot
school: conjuration
tier: T2-high
description: Plan and verify an interruptible Linux build or test on an authorized Google Cloud sandbox. Use when local hardware cannot reproduce the workload.
reviewBy: "2027-03-14"
disable-model-invocation: true
---

# infra-gcp-spot

Start from the failing command, the exact revision and the host property it needs. Look for an existing approved host first. Verify current project, region, limits, credit eligibility and the repository's sandbox instructions.

## Before provisioning

- Leave capacity for other teams; check current usage and queued work.
- Fix the maximum authorized cost including disks, traffic and retries.
- Dedicated non-production project with no path to production data.
- Prefer the project's isolated launcher. Inspect name, network, service identity, image and resource expiry before any change.
- Private connection, drill inputs, no inherited service account.
- An enforced termination deadline. A label cannot end a job.

## Run and recover

Record instance identity, region, start time and owner, and confirm the checked-out commit and required binaries on the host. Smoke check first, concurrency bounded by observed memory. Durable source and checkpoints live outside the temporary machine. After an interruption verify earlier results and remaining budget before restarting, and reconcile completed writes before repeating a step.

```sh
git rev-parse HEAD
gcloud compute instances list --filter="labels.job=<job-id>" --format="table(name,zone,status)"
```

## Close the job

Collect the command, exit status, test names and required artifacts, verify their integrity and confirm sensitive data stayed inside its boundary. Release only resources this job created, through the documented cleanup path. After termination check for leftover disks, addresses and snapshots. Keep estimated and posted charges apart and list anything still alive.

## Counterspell

Falsifier: a resource created by the job still exists after cleanup, or the cost exceeds the authorized maximum. Exit 1 on either; exit 2 when the meter cannot be read.

## Done means

Exact code and host, untested behavior, resource state after cleanup and the cost data the meter offers.
