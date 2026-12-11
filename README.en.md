# Irodori-TTS Annotator

[日本語](README.md) | English

An **unofficial** web GUI for writing scripts with [Irodori-TTS](https://github.com/Aratako/Irodori-TTS) v5 natural-language tags (`[...]` and scoped tags `<...>`) and generating speech from them.
This app assumes that Irodori-TTS v5 is available to you. See the upstream repository for details on Irodori-TTS.

> [!NOTE]
> The user interface is in Japanese, and the tag search works from Japanese phrases. Irodori-TTS itself is a Japanese TTS model.

## Features

- **Tag-aware script editor**: completion of English tags after `[` / `<`, checks for matching scoped tags, and wrapping a selection in a tag.
- **Find tags from Japanese**: suggests English tags for a Japanese phrase such as 「恥ずかしそうに」 (shyly), and replaces tags written in Japanese with English ones.
- **Automatic tagging**: an LLM proposes tags for untagged text. Proposals are shown provisionally, and you accept or reject them one by one.
- **Speech generation**: generates speech per sentence or for the whole text with [Irodori-TTS-Server](https://github.com/Aratako/Irodori-TTS-Server), and keeps takes so you can compare them. You can also register reference voices.

## Requirements

- Python 3.12 and [uv](https://docs.astral.sh/uv/)
- Node.js 22 or later (to build the web UI)
- For speech generation: [Irodori-TTS-Server](https://github.com/Aratako/Irodori-TTS-Server) (default `http://127.0.0.1:8088`)
- For the LLM features (building the tag dictionary, automatic tagging, composing tags): an OpenAI-compatible API and its API key. The default configuration uses Muse Ember (`muse-ember-1.1`) on the Meta Model API.

Development and testing are done on Windows, and the command examples use PowerShell.

## Setup

```powershell
uv sync --extra retrieval      # to use the embedding model for tag search from Japanese; omit --extra retrieval otherwise
cd web
npm install
npm run build
cd ..
```

The tag list (`tags.csv`) and the examples (`tag_examples.md`) of upstream Irodori-TTS are required. They are downloaded automatically from a pinned upstream commit the first time you run `serve` or a similar command (you can also fetch them in advance with `uv run irodori-annotator spec fetch`).

To change settings, copy `annotator.example.toml` to `annotator.toml` and edit it.

## Choosing an LLM

The LLM is used to build the tag dictionary, for automatic tagging, and to compose tags (the editor, English tag completion and checks, and speech generation work without an LLM).
Any OpenAI-compatible Chat Completions API works. Copy `.env.example` to `.env` in the repository root and put your API key there (`.env` is not tracked by Git).

> [!IMPORTANT]
> The LLM features send your script text and tag descriptions to the provider of the API you configure. Check that API's terms of service, usage policies, and how it handles what you send (whether it is used for training). See [Notes and disclaimer](#notes-and-disclaimer) for details.

```dotenv
META_API_KEY=...     # for the default (Muse Ember on Meta)
OPENAI_API_KEY=...   # when switching to OpenAI
```

Which API to use is set by a profile in `annotator.toml`. The one named by `[llm] default` is used, and `--profile` switches it temporarily on the CLI.

```toml
[llm]
default = "openai"

[llm.profiles.openai]
base_url = "https://api.openai.com/v1"
model = "gpt-5.4-mini"
api_key_env = "OPENAI_API_KEY"            # the name of the environment variable, not the key itself
reasoning_effort = "low"
max_tokens_param = "max_completion_tokens" # required by OpenAI reasoning models
```

`annotator.example.toml` has examples for Meta, OpenAI, Gemini, OpenRouter, and Ollama (local).

| Key | Description |
| --- | --- |
| `api_key_env` | Name of the environment variable that holds the key. An empty string means no key (local LLMs such as Ollama or LM Studio) |
| `reasoning_effort` | Reasoning effort. Set it to an empty string for models that do not support it (it is then not sent) |
| `response_format` | `json_schema` (default; passes the schema to the API to enforce the shape) or `json_object` (asks only for JSON and puts the schema in the prompt; for APIs without `json_schema` support) |
| `max_tokens_param` | Name used to send the output limit: `max_tokens` (default) or `max_completion_tokens` |

Tested with Muse Ember (`muse-ember-1.1`, the default) and Muse Spark (`muse-spark-1.3`, `muse-spark-1.3-contributor`) on Meta, and with OpenAI `gpt-6-luna` (both `json_schema` and `json_object`).

## Building the tag dictionary

Finding tags from Japanese uses a tag dictionary, `specs/irodori-v5/dictionary.jsonl`, which adds Japanese translations to the tag descriptions (about 17,000 entries in `specs/irodori-v5/tags.csv`, fetched from upstream).
You need to build the dictionary once with your own API key (about USD 0.40 with the default Muse Ember; `--dry-run` gives an estimate).

```powershell
uv run irodori-annotator dict build --dry-run   # count and cost estimate only
uv run irodori-annotator dict build --limit 200 # trial run (written to data/dict_build/)
uv run irodori-annotator dict build             # full build; rerun to resume if interrupted
uv run irodori-annotator dict build --profile openai  # build with a non-default profile
```

## Tag search from Japanese (embedding index)

The search that finds English descriptions from Japanese instructions combines an embedding model (`cl-nagoya/ruri-v3-130m`) with BM25. Without `--extra retrieval`, it runs on BM25 only (`/api/v1/suggest/status` returns `engine: "bm25"`). The index is stored in `specs/irodori-v5/index/`.

```powershell
uv run irodori-annotator index build
```

If you have not built the index, it is built in the background after `serve` starts. The model is stored in `[models] cache_dir` (default `data/models`). `[suggest]` lets you disable it (`enabled = false`) or change the model.

## Running

```powershell
uv run irodori-annotator serve
```

Open `http://127.0.0.1:7880/` in your browser. The first start can take a few minutes while torch loads.

The app can also start and stop Irodori-TTS-Server. Put the server's start command and working folder in `[tts.launch]` in `annotator.toml`, and a start button appears in the generation panel (`serve --with-tts` starts both together).

Documents and takes (generated audio) are saved in `data/documents` (setting `[storage] dir`). Deleted documents are only moved to `data/trash` and stay there until you remove them.

## Development

```powershell
uv sync --extra dev --extra retrieval
uv run pytest
uv run ruff check .
cd web
npm run dev        # http://localhost:5173 (start the backend separately)
npm run dev:mock   # run the UI alone without the backend
npm test
npm run typecheck
npm run e2e        # end-to-end check against the mock (requires Google Chrome and the tag dictionary)
```

Requirements are in [docs/requirements.md](docs/requirements.md), the design in [docs/design.md](docs/design.md), and the API in [docs/api.md](docs/api.md) (all in Japanese).

## Notes and disclaimer

- This is an unofficial tool, not affiliated with the author of upstream Irodori-TTS.
- This app is provided "as is" under the MIT License, without warranty of any kind. The author is not liable for any damage arising from its use ([LICENSE](LICENSE)).
- Use of the generated speech is subject to the license of the Irodori-TTS model.

### Using LLMs

- **Follow the terms of service and usage policies of the API you use.** This tool does not distribute API keys; you call the API with your own key under your own agreement. Also be aware of how the provider handles what you send.
- **Whether adult content is allowed depends on the model.** Some APIs may treat it as a usage-policy violation or refuse it. Dictionary building keeps refused descriptions as `refused` and continues.
- **Do not distribute LLM output as training data for AI models.** Many API terms prohibit using output to build competing models. This tool only uses the output inside the app and is not intended for AI training.

## License

[MIT](LICENSE).

Files fetched from upstream [Irodori-TTS](https://github.com/Aratako/Irodori-TTS) (`docs/tags.csv`, `docs/tag_examples.md`) are subject to the upstream license.

## About development

This tool was developed together with [Claude Code](https://claude.com/claude-code) (Anthropic).
