# AGENTS.md

## IMPORTANT

you MUST NOT use `autobuild:signed` or `sign:firefox` commands in your local environment. These commands are only for the CI/CD pipeline and will not work on your local machine.

## Code style

Prefer clear naming, simple structure, and self-explanatory code. Only add comments when they explain something that isn't obvious from the code itself.

Focus on why something is done, important assumptions, constraints, edge cases, and workarounds. Skip comments that merely describe what the code does.

Write comments like a developer leaving a quick note for a teammate.

- use simple, natural, and informal language
- prefer starting with a lowercase letter
- keep comments short, ideally a single line
- avoid unnecessary punctuation and trailing periods
- avoid complex sentences, formal wording, and overly detailed explanations
- get straight to the point without introductory phrases or filler

If clearer code makes a comment unnecessary, improve the code instead.

## User Interface Component

You MUST prefer use `vot-block` instead of `div`, `span`, `p` and etc for unified styles on every websites.

You MUST place all components inside `src/components/*` folder. You MUST use `solid-js` for creating components. All styles SHOULD BE in separated `.scss` files.

Each component MUST follow this structure:

```text
src/components/**
  ├── ComponentName.tsx
  └── ComponentName.scss
```

You SHOULD prefer using Material You (Material Design 3) like design system for creating components. You MUSTN'T use any external UI libraries (like Material UI, Ant Design, etc.) for creating components

You SHOULD be careful with `!important;` CSS rules as they might have been set for a reason and could be important for one of the supported websites.

You SHOULD use `em` or `px` instead of `rem`.

## File naming and structure

- Avoid repeating the parent directory name in file names.
  Prefer `translation/handler.ts` over `translation/translationHandler.ts`.
  SolidJS components are exempt from this rule. Follow their own naming conventions.

- Use specific, descriptive file names that reflect their purpose.
  Avoid generic names like `shared.ts`, `common.ts`, `misc.ts`, or `helpers.ts`.

- Do not create `index.ts` files solely for re-exports.
  Use them only when they define a meaningful public API for a module.
  Otherwise, prefer direct imports.

## Localization

You MUST use `t("key")` for all user-facing localized strings.

Do NOT hardcode localized text directly in the source code.

If a required localization key does not exist, do NOT modify localization files manually. Ask the user to add the new string by running:

```bash
bun localize
```

Only use the new localization key after it has been added through this command.

## Commits

ALWAYS write commit messages in English. You MUST use the semantic commits format. NEVER use `src/localization/locales/*` files to write commit messages, except in the case where these are the only changes.

NEVER make push or pull requests without ASK an user!

## GM API

Never use `unsafeWindow`!

## Browser

### Minimal versions

Before use new JS features check that it's supported by the Firefox 106 and Chrome 106. You can check it on [caniuse.com](https://caniuse.com/).

### YouTube API

You can check static fields of `YoutubeHelper` from `@vot.js/ext/helpers/youtube` package to get some useful typed methods instead of reimplement it yourself.
