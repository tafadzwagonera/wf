---
name: react
description: >-
  Frontend design conventions for React/TypeScript/RTK Query/SCSS stacks. Use before writing or
  editing any .jsx or .tsx file in an interactive session — always before the first Edit/Write of this
  session, not only when a React question comes up.
---

**Category:** Stack skill.

Write code that reads like the surrounding code. These are the team's opinions on the points where a model's defaults differ; treat them as the standard to write new code to, not as a checklist. Where the surrounding code and this guidance disagree, the guidance wins: write the new code to it and mention the gap, so the drift is visible and the reader can decide whether to bring the rest of the file in line.

## Components

> How React components are shaped and organised.

Function components with typed props are the current standard; class components and `.js` files are legacy that survives until touched for other reasons. One component per file keeps each easy to find, move, and delete.

- Write new components as function components in TypeScript. Declare `type XProps = {…}` above the component and type it with `FC<XProps>`.
- Keep one component per file; small private helpers may share the file.
- Give a multi-file component its own folder (`Name/Name.tsx`, its stylesheet, an `index.ts` re-export). Keep a single-file component flat.
- Group feature-specific pieces (`components/`, `hooks/`, `types.ts`) under the feature's page folder instead of the shared components folder.
- Extract inline unions into named types. Put types shared across features in the common types folder.
- Edit a class or `.js` component in place when the change is small; convert it only when the change is large enough to justify it.

```tsx
type SettingRowProps = {
  title: string
  onToggle: (enabled: boolean) => void
}

const SettingRow: FC<SettingRowProps> = ({ onToggle, title }) => (
  <div className='setting-row'>
    <h3 className='setting-row__title'>{title}</h3>
    <Switch onChange={onToggle} />
  </div>
)

export default SettingRow
```

## State and Data Fetching

> Where server data, shared client state, and local state each live.

Server data is cached and invalidated by RTK Query, so components should not re-implement that with ad-hoc fetching. Legacy Flux stores still run in parts of the app; extend them only where a feature already depends on them.

- Fetch and mutate server data through RTK Query endpoints injected into the shared API (`service.enhanceEndpoints({ addTagTypes }).injectEndpoints(...)`), one file per domain, exported as `useXQuery` / `useXMutation`. Do not call `fetch()` from components.
- Declare `providesTags` on queries and `invalidatesTags` on mutations so lists refresh without manual refetching.
- Key request and response types by endpoint name in the shared `Req` / `Res` type maps.
- Use `useState` for form and UI state local to a component, and a context provider for state shared down one subtree.
- Use a Redux slice only for client state that must be shared app-wide or persisted.
- Do not start a new Flux store or dispatcher action for new work.

```ts
export const segmentService = service
  .enhanceEndpoints({ addTagTypes: ['Segment'] })
  .injectEndpoints({
    endpoints: (builder) => ({
      getSegments: builder.query<Res['segments'], Req['getSegments']>({
        providesTags: [{ id: 'LIST', type: 'Segment' }],
        query: ({ projectId }) => ({ url: `projects/${projectId}/segments/` }),
      }),
    }),
  })

export const { useGetSegmentsQuery } = segmentService
```

## Forms, Modals, and Feedback

> How user input and confirmation flow through the UI.

Reusing the shared form controls and modal helpers keeps validation, focus handling, and styling consistent across screens.

- Build forms from controlled inputs with the shared `Input`, `InputGroup`, and `Button` components; do not add a form library for one screen.
- Open dialogs with the shared imperative helpers (`openModal`, `openConfirm`) and put dialog bodies in the modals folder as their own components.
- Confirm destructive actions with `openConfirm` marked `destructive`, never `window.confirm`.
- Surface results with the shared toast helper instead of custom alert markup.

## Styling

> How styles and design tokens are applied.

Design tokens are generated from one source, so using them keeps colour, spacing, and dark mode consistent and lets a theme change land everywhere at once. Utilities cover most layouts, which keeps component stylesheets small.

- Reach for token utility classes (`bg-surface-*`, `text-*`, `border-*`, `rounded-*`) and the Bootstrap layout and spacing utilities first.
- Add a component stylesheet next to the component only for what utilities cannot express, with BEM-style class names (`.setting-row__header`).
- Take colours and spacing from the token files; do not hard-code hex values or inline `style={{}}`.
- Never edit generated token files. Change the token source and re-run the generator.
- Compose conditional class names with `classnames`.
- Use the shared `Icon` component for icons; do not add another icon library.
- Design mobile-first and check both light and dark mode.

## Accessibility

> The baseline every user-facing interface meets.

Linting does not catch most accessibility problems in this stack, so they are checked by hand.

- Meet **WCAG 2.1 Level AA**.
- Use real elements (`button`, `label`, headings in order) instead of styled `div`s. When a custom control is unavoidable, give it the matching `role` and keyboard handling (as the shared switch does with `role='switch'`).
- Give every control a programmatic label (`<label>`, `aria-label`, or `aria-labelledby`), and give icon-only buttons an `aria-label`.
- Make every interactive element reachable and operable by keyboard, with a visible focus indicator.
- Check new reusable components in Storybook with the a11y addon.

## Code Style

> What the formatter and linter already enforce.

Run the project's ESLint auto-fix on every file you edit; formatting follows from it.

- Prettier: no semicolons, single quotes (including JSX), trailing commas, 80 columns, 2-space indent.
- Alphabetise object keys and destructured keys, as the sort rules expect.
- Use template literals instead of string concatenation, and avoid nested ternaries.
- Satisfy `react-hooks/exhaustive-deps` by fixing the dependency list, not by silencing the rule.
- Import through the configured aliases (`common/*`, `components/*`, `project/*`) in new code, but follow the neighbouring file's style when editing it.
- Prefer a specific type over `any`, and fix a type error instead of adding `@ts-ignore`.

## Feature Flags

> Gating UI behind a flag.

- Add a flag only when the task asks for one.
- Read flags through the app's existing helpers (for example `Utils.getFlagsmithHasFeature('name')` / `Utils.getFlagsmithValue(...)`) and not through a new hook or provider.

## Testing

> Where each kind of check belongs.

- Put pure logic in unit tests: `*.test.ts` files that Jest picks up (the config does not match `.test.tsx`). Table-style `it.each` cases suit input/output logic.
- Cover user flows with Playwright `*.pw.ts` tests that select elements through the `data-test` attribute (`byId('name')`) and use the shared users and projects from the e2e config. Tag them `@oss` or `@enterprise`.
- Document reusable components as Storybook stories under `documentation/`.

## Scope

This skill applies only to repos using React with TypeScript, RTK Query, and SCSS. Where a repo's own agent instructions file or lint config says otherwise, that wins. Do not configure it for other stacks.
