# dsh-worldbook

Keyword-triggered local worldbook injection for DeepSeek Harness (Cordis bundle).

`dsh-worldbook` scans recent conversation text, activates matching entries, and injects them silently as a snapshot message. It can also distill new entries from recent dialogue and write them back to the worldbook JSON file.

## Features

- **Local keyword activation**: no network required for matching.
- **SillyTavern-style fields**: `key`, `keysecondary`, `selectiveLogic`, `constant`, `order`, `probability`, etc.
- **Hot reload by mtime**: worldbook file changes are picked up without restarting DSH.
- **Optional auto-distillation**: periodic model call can `add` / `update` / `retire` entries.
- **World state tracking**: optional per-arc world clock/state file with deterministic advance/render.
- **Audit tools**: `worldbook_status`, `worldbook_search`, `worldbook_arc`, `worldbook_world`, `worldbook_distill`, `worldbook_clear`.

## Install / Use

This package is a DSH Cordis bundle (`dsh.bundle.patch` points to `cordis.patch.yml`).

For local development in this repo layout:

```json
{
  "dependencies": {
    "@local/worldbook": "link:/path/to/dsh-worldbook"
  }
}
```

Enable the plugin in your profile patch (see `cordis.patch.yml` for a minimal entry).

## Configuration

All fields are optional unless noted.

| Field | Default | Description |
|---|---:|---|
| `bookPath` | `<bundle>/books/main.json` | Worldbook JSON path. Empty string disables the plugin. |
| `stateDir` | *(derived)* | World-state directory. Empty: if `bookPath` is set, defaults to sibling `state/` next to `books/`; if no explicit `bookPath`, no bundle-local state is written. |
| `directivesFile` | `""` | JSON file with directive overrides: `formatNotice`, `playDirective`, `receiptBoundary`, `roleplayNote`, `formatKey`, `directiveKey`. |
| `directives` | `{}` | Inline directive overrides (higher priority than `directivesFile`). |
| `scanDepth` | `6` | Recent messages to scan. |
| `maxChars` | `2000` | Max injected chars per step. |
| `inject` | `true` | Enable injection. |
| `learn` | `true` | Enable auto-distillation. |
| `learnEveryTurns` | `4` | Distill every N turns. |
| `learnMinChars` | `240` | Skip distillation when transcript is too short. |
| `learnProvider` | `opencode-go` | Provider for distillation calls. |
| `learnModel` | `deepseek-v4.1-flash` | Model for distillation calls. |
| `learnMaxAdd` | `5` | Max new entries accepted per distillation. |
| `learnCooldownMs` | `600000` | Cooldown after failed distillation. |
| `maxTotalChars` | `60000` | Total entry-content budget; over budget blocks adds (updates still allowed). |
| `maxRecursionSteps` | `2` | Recursive activation depth (`0` = single pass). |
| `roleplayPresets` | `[]` | If non-empty, only these session presets receive story-layer injection. |
| `worldTick` | `true` | Enable world-state ticking. |
| `idleMinutes` | `1` | Minimum world minutes per turn. |
| `worldPath` | `""` | Explicit world-state JSON path override. |

### External private data / directives

The public bundle does not ship private worldbooks or private prompts. Keep private data outside the repo and point config at it:

```yaml
- id: worldbook
  name: '@local/worldbook'
  config:
    bookPath: 'C:/path/to/private/books/main.json'
    stateDir: 'C:/path/to/private/state'
    directivesFile: 'C:/path/to/private/directives.json'
```

`directives.json` example:

```json
{
  "formatNotice": "Custom format notice...",
  "playDirective": "Custom opening directive...",
  "receiptBoundary": "Custom receipt boundary...",
  "roleplayNote": "Custom roleplay note..."
}
```

## Worldbook JSON format

SillyTavern-compatible object map (`entries` keyed by uid). Minimal example:

```json
{
  "name": "Example Worldbook",
  "entries": {
    "0": {
      "uid": 0,
      "comment": "Example: Harbor Town",
      "key": ["harbor", "port"],
      "content": "Harbor Town is a small coastal settlement...",
      "constant": false,
      "selective": true,
      "selectiveLogic": 0,
      "order": 100
    }
  }
}
```

See [`samples/example-worldbook.json`](samples/example-worldbook.json).

## Verification

```bash
node verify.mjs
```

The verifier covers core matching/merge logic and both default (neutral) and external-directives override modes.

## Contributing

Changes to code or documentation follow this delivery flow:

1. **Feature branch**: work on a branch such as `feat/<slug>`, `fix/<slug>`, or `docs/<slug>`. Do not push directly to `main`.
2. **Public safety scan**: before pushing, run [`scripts/check-public-safety.mjs`](scripts/check-public-safety.mjs):

   ```bash
   node scripts/check-public-safety.mjs --root .                    # working tree
   node scripts/check-public-safety.mjs --root . --git              # working tree + all history objects and commit messages
   node scripts/check-public-safety.mjs --range origin/main..HEAD   # history + the diff you are about to push
   ```

   The scan covers the working tree only by default. `--git` adds every reachable git object and commit message; `--range <range>` implies `--git` and also scans the added lines of that diff. Every mode fails closed on accidental private data, local paths, credentials, and runtime artifacts. Push only when the scan reports zero hits.
3. **Search related work**: check the repository's issues, pull requests, and discussions (when enabled) for related or already-fixed items.
4. **Pull request**: open the PR with `gh pr create`. In its `## Related` section, list full links to related items, or state that the search found none and name the search terms.
5. **Merge and sync**: after review and CI (when configured) pass, merge the PR — no separate manual approval step is needed — then sync the local `main` branch:

   ```bash
   git fetch origin && git merge --ff-only origin/main
   ```

Repository rules:

- Never bypass the pull-request flow by pushing to `main`.
- Do not create releases or tags, or bump the `version` field in `package.json`, unless the change itself requires it — and say so in the pull request.
- Keep private data out of the repository. Personal worldbooks, prompt overrides, and runtime state belong outside the repo and are covered by `.gitignore`; extend `.gitignore` when adding a new private-data location.
- Do not put local filesystem paths, names of private repositories, or internal ticket/session identifiers into code, docs, commit messages, or pull request text.

## License

MITNC-1.0 (MIT + NO CLAUDE License). See [LICENSE](LICENSE).
