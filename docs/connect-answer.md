# Connect AI answers to agentaab

How to publish `answer-from-graph` and make one real call from a local Explorer. Answers only. Extraction is a separate agentaab business (`explorer-extraction`) and is not covered here,
and organize (`propose-graph-patch`) cannot be published yet.

Status: prepared and rehearsed against a local fake gateway, with the redirect handling of #141 in place (the smoke script's `--ask` passes end to end). **Nothing is published and no real call was made** when this was written; check agentaab for the current state.

`capability/publish/answer-from-graph.json` is the file to publish. agentaab's validator accepts it. It does not accept
`capability/answer-from-graph.json`, which is the target for structured result policies. Both are generated from
`src/conversation/answerContract.ts` (`UPDATE_CAPABILITY=1 pnpm test`), except for the `model` block of the published file.

## Before you start

- **Own business.** Explorer calls the business's default capability, so answers need a business of their own, next to extraction's.
- **Model credential.** agentaab allows its own model keys business by business (`RUNTIME_PROVIDER_SECRET_SCOPES`). `explorer-answer`
  must be listed for `LITELLM_API_KEY`, as jerryleooo/agentaab#1569 does for `explorer-extraction`. Merging such a change deploys the
  production gateway. Until then step 2 reports `credential_forbidden`.
- **Model.** The published file sets the model to `auto` (the value extraction's business uses, which is configured in agentaab, not in this repository). Which model that selects is not known before a run.

## Steps

Run from the repository root, signed in to the `agentaab` CLI as the creator.

1. Create the business. `private`, the default, answers the runtime with 404. Use the slug it prints if it is not `explorer-answer`.

   ```bash
   agentaab businesses create --name "Explorer answer" --type prompt --visibility embed
   ```

2. Save the draft, then check the model. Go on only when the credential is reported as configured.

   ```bash
   agentaab single-agent update explorer-answer --definition "$(cat capability/publish/answer-from-graph.json)"
   ```

   ```bash
   agentaab model-readiness check explorer-answer
   ```

3. Run the draft once. **Paid model call 1.** Expect a bare JSON object with `coverage`, `segments` and `gaps`.

   ```bash
   agentaab single-agent preview explorer-answer --input '{"question":"Is onboarding too long?","graph_context":"{\"t\":\"node\",\"id\":\"n1\",\"type\":\"hypothesis\",\"title\":\"Onboarding is too long\"}","draft_context":"","language":"en"}'
   ```

4. Publish. **This makes the capability live.**

   ```bash
   agentaab releases publish explorer-answer --yes
   ```

5. Read the release id that the runtime reports. Explorer refuses any other.

   ```bash
   curl -s https://api.agentaab.com/api/app/explorer-answer/runtime-config | jq -r .capability_release.id
   ```

6. Create a server key. It is printed once. Put it straight into `.dev.vars`, never into a chat or a commit.

   ```bash
   agentaab runtime keys create explorer-answer --name explorer-local --yes
   ```

7. Write `.dev.vars` (git-ignored) in the repository root:

   ```
   AGENTAAB_API_URL=https://api.agentaab.com/api
   AGENTAAB_ANSWER_BUSINESS_SLUG=explorer-answer
   AGENTAAB_ANSWER_RUNTIME_TOKEN=<sk_app_…>
   AGENTAAB_ANSWER_RELEASE=<release id from step 5>
   ```

   Leave `AGENTAAB_ANSWER_STRUCTURED_RESULT` unset: this release does not produce structured results.

8. Start Explorer on a throw-away database, so the test never touches your map.

   ```bash
   pnpm exec wrangler d1 migrations apply DB --local -c wrangler.dev.jsonc --persist-to node_modules/.tmp/ask-d1
   ```

   ```bash
   EXPLORER_PERSIST_DIR=node_modules/.tmp/ask-d1 pnpm exec vite dev --port 5199 --strictPort --host localhost
   ```

9. In a second terminal, check the configuration (free), then ask one question. **Paid model call 2.**

   ```bash
   node scripts/smoke-ask-ai.mjs http://localhost:5199
   ```

   ```bash
   node scripts/smoke-ask-ai.mjs http://localhost:5199 --ask
   ```

It passes when the question is answered, the release and trace id are recorded, at least one quote from the map was verified, and
the map did not change. The model name is missing from the record: agentaab reports it where Explorer does not read it yet.

## When it fails

The script never retries. Look at the run first: `agentaab runs list explorer-answer`.

| Code | Meaning |
| --- | --- |
| `CAPABILITY_RELEASE_MISMATCH` | `AGENTAAB_ANSWER_RELEASE` is not the live release. Repeat step 5 after every publish |
| `capability_out_of_date` | The published input schema is not this definition's |
| `report_contract_mismatch` | The model did not return the expected JSON. The run was probably charged |
| `runtime_unavailable` | No answer from agentaab. The run may still have completed and been charged |
| Answered, but no verified quote | The model changed the passages it quoted, so Explorer dropped them |

To undo: remove the `AGENTAAB_ANSWER_` values, then `agentaab runtime keys revoke --slug explorer-answer --id <key-id> --yes` and
`agentaab businesses unpublish explorer-answer --yes`.
