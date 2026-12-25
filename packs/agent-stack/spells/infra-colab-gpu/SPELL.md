---
name: infra-colab-gpu
school: conjuration
tier: T1-ritual
description: Estimate notebook compute units for a permitted GPU batch. Use for embeddings, model inference or training when startup and interruption affect cost.
reviewBy: "2027-03-14"
disable-model-invocation: true
---

# infra-colab-gpu

Confirm an interactive notebook suits the task. Persistent services, remote coding sessions and host-level integration tests belong on an approved build host. Check the service's current terms and data restrictions.

## Read the right meter

Note the assigned accelerator, memory, available units and consumption rate, plus reset or expiry and session limits. Cloud project credits and notebook units can differ in eligibility. Record actual readings even when the hardware differs from the request.

## Measure one batch

Use representative input lengths including outliers. Time setup, execution, validation and saving separately and count accepted outputs. Grow the batch only while peak memory stays inside the observed limit, and confirm batching keeps output order and quality.

```sh
node -e "const setup=3, batch=1.5, n=10, rate=8; const min=setup+batch*n; console.log('min', min, 'units', (min/60*rate).toFixed(1))"
```

Setup 3 minutes plus 10 batches at 90 seconds is 18 minutes, 2.4 units at 8 units an hour, before saving or retries. If the meter rounds per session, apply that to the whole session. Show the normal estimate and the cost of one resume.

## Make interruption ordinary

- Save progress to authorized storage at a batch boundary.
- Record input digest, model revision, configuration and completed item keys.
- Resume a short run and confirm each expected result appears once.
- Private inputs stay off public hosts.
- Validate saved output; release only the runtime assigned to this job.
- Read the final meter and flag slow-updating counters as uncertainty.

## Counterspell

Falsifier: resume produces a duplicate or missing item, or the final meter exceeds the estimate plus one resume. Exit 1 on either.

## Done means

Plan names the measured accelerator, throughput, unit budget, recovery point and output checks. Completed jobs include the final usage reading.
