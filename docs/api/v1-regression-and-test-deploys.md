# Public API v1: starting regression runs and test deploys

Two writes let an organization API key start work on one of its projects:

| Operation | Method, path | Scope | Success |
| --- | --- | --- | --- |
| Start a regression run | `POST /api/v1/projects/{projectId}/regression-runs` | `regression:run` | `201 { cards }` |
| Start a test deploy | `POST /api/v1/projects/{projectId}/test-deploys` | `deploy:test` | `202 { run, runs, message }` |

Both go through the same server commands as the web app, as the key's operator user. The API never talks to a
workstation itself: the runner receives the work exactly as it does when a person starts it in Guildwise.

## Headers

- `Authorization: Bearer gwo_…` (required)
- `Idempotency-Key: <your unique value>` (required). Repeating a request with the same key and body returns the stored
  answer with `Idempotent-Replayed: true` and starts nothing. The same key with another body is `422
  idempotency_key_reused`. A missing header is `400 idempotency_key_required`.
- Every answer carries `Guildwise-Api-Version`.

## Start a regression run

Request body (unknown fields are refused):

```json
{ "platform": "web" }
```

`platform` is `web`, `mobile` or `both` (one regression card per platform).

Response `201`:

```json
{
  "cards": [
    {
      "id": "…", "ref": "TOY-12", "title": "Regression run (web)", "status": "queued", "stage": "test",
      "priority": 0, "repoId": "…", "assignee": null, "blocked": false, "updatedAt": "…", "platform": "web"
    }
  ]
}
```

The regression cards are queued at Test for the testers, owned by the key's operator. Follow them with
`GET /api/v1/cards/{card}`.

## Start a test deploy

Request body (unknown fields are refused; give `commit` or `card`, not both):

```json
{ "env": "staging", "commit": "abc1234" }
```

| Field | Meaning |
| --- | --- |
| `env` | An environment of the project's approved delivery recipe. |
| `commit` | Optional. A merged commit of the project (7 to 64 hex characters). Absent: the environment's own branch and gate decide. |
| `card` | Optional. A card id or ref of this project: its merge commit is deployed. A card that was not merged is refused. |

Response `202`:

```json
{
  "run": {
    "id": "…", "env": "staging", "production": false, "commit": "abc1234…", "status": "queued",
    "waitingFor": null, "requestedBy": "ci-bot (API key)", "createdAt": "…", "finishedAt": null, "target": "staging-1"
  },
  "runs": [ { "...": "one entry per target of the environment" } ],
  "message": "…"
}
```

`run` is the first target that was not refused. Each entry of `runs` is one target; refused entries add `refusal`,
`detail` and `missing`.

`status`:

- `queued`: released, on its way to the workstation.
- `waiting_release` with `waitingFor: "owner"` or `"ceo"`: the recipe leaves the release to the owner or Ada.
- `waiting_ci`: held until CI passes on the commit.

Follow the run with `GET /api/v1/projects/{projectId}/deploys`.

### Who releases

The same deploy checks as the web app apply: the approved recipe at its exact version, the environment and its targets,
the gate, CI, signing, freezes and release windows, one open run per environment. A key never releases more than an
automatic rule: it is released at once only when the recipe says `releasedBy: auto`, otherwise it waits for the owner or
Ada. Only merged commits are deployed. **A key never deploys to a production target.**

## Errors

| Situation | Status, code |
| --- | --- |
| Project outside the key, or not visible to its operator | `404 project_not_found` |
| Missing scope | `403 insufficient_scope` |
| An environment with a production target | `403 never_by_key`, `details.reason: "production"` (nothing is written) |
| Unknown environment | `404 env_not_found` |
| `card` outside the key's projects or in another project | `404 card_not_found` |
| `card` not merged | `409 card_not_merged` |
| Both `commit` and `card`, an unknown field, a bad platform or commit | `400 validation_error` |
| A `passkey` field | `400` |
| Project archived, no test stage, no repository (regression) | `409 project_archived`, `no_test_stage`, `no_repo` |
| Every target refused by the deploy checks | `409 <reason>` (for example `commit_not_allowed`, `gate_unsatisfied`, `recipe_not_approved`, `run_in_progress`), `details.runs` |
| A commit that does not exist | `422` |
| More than 6 starts per hour per key | `429 rate_limited`, `details.limit: "run_starts_per_hour"` |
| More than 30 writes per minute or 500 per hour | `429 rate_limited` |

## Limits

Both operations count in the `write` class (30 per minute, 500 per hour). On top of that a key starts at most 6
regression runs or test deploys per hour together; refused starts and replays do not count. `GET /api/v1/me` reports it
as `limits.run.perHour`.

## Examples

```sh
curl -X POST "https://guildwise.example.com/api/v1/projects/$PROJECT_ID/regression-runs" \
  -H "Authorization: Bearer $GUILDWISE_KEY" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"platform":"web"}'
```

```sh
curl -X POST "https://guildwise.example.com/api/v1/projects/$PROJECT_ID/test-deploys" \
  -H "Authorization: Bearer $GUILDWISE_KEY" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"env":"staging","card":"TOY-42"}'
```
