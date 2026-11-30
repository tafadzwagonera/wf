---
name: ux
description: >-
  Framework-agnostic accessibility, styling, and responsive design conventions for user-facing UI. Use
  before writing or editing any .css, .html, .htm, .vue, .jsx, or .tsx file in an interactive session
  — always before the first Edit/Write of this session, not only when an accessibility or styling
  question comes up.
---

**Category:** Cross-cutting skill.

Write code that reads like the surrounding code. These are the team's opinions on the points where a model's defaults differ; treat them as the standard to write new code to, not as a checklist. Where the surrounding code and this guidance disagree, the guidance wins: write the new code to it and mention the gap, so the drift is visible and the reader can decide whether to bring the rest of the file in line.

## Accessibility

> The baseline every user-facing interface meets, regardless of framework.

Accessibility is a correctness and legal requirement, not a polish step. Semantic markup, labelled controls, keyboard support, and sufficient contrast are what make an interface usable with assistive technology, and they are far cheaper to build in than to retrofit.

- Meet **WCAG 2.1 Level AA** for all user-facing UI.
- Use semantic HTML elements for their meaning (`button`, `nav`, `main`, `label`, headings in order) rather than styling generic `div`/`span` to imitate them.
- Choose heading levels from the page's outline and get the visual size from styles. A shared component should not change a page's only `h1` to match its look, because screen-reader users navigate by heading level.
- When a custom control is unavoidable, give it the matching `role`, accessible name, and keyboard handling.
- Label every form control programmatically (a `<label>`, `aria-label`, or `aria-labelledby`), give icon-only buttons an `aria-label`, and associate errors with their field.
- Support full keyboard operation: every interactive element is reachable and operable with the keyboard, in a logical tab order, with no keyboard traps.
- Keep a visible focus indicator. Do not remove focus outlines without an equally clear replacement.
- Provide meaningful `alt` text for informative images and empty `alt=""` for purely decorative ones.
- Meet WCAG AA contrast ratios: 4.5:1 for normal text, 3:1 for large text and meaningful UI/graphical elements.
- Do not rely on colour alone to convey state or meaning; pair it with text, an icon, or a pattern.
- Leave sound under the user's control. Don't start audio on its own, and give media with sound a visible way to mute or stop it, since unexpected audio disrupts everyone and collides with screen readers.
- Treat motion as an enhancement that respects the user's system settings. Smooth scrolling, parallax, and large-scale animations can trigger nausea or dizziness in people with vestibular disorders, so apply them only when the user has not requested reduced motion (for example, within `@media (prefers-reduced-motion: no-preference)`). Keep the page fully usable without these effects, and preserve essential feedback, such as loading indicators and focus changes.
- Verify accessibility automatically where the project supports it (an a11y addon, linter, or CI audit) and treat regressions as blocking.

```html
<!-- avoid: a div pretending to be a button, no label, focus removed -->
<div class="btn" onclick="submit()">Save</div>
<input style="outline: none" />

<!-- prefer: real semantics, an associated label, visible focus -->
<button type="button">Save</button>
<label for="email">Email</label>
<input id="email" type="email" />
```

## Styling & Responsive Design

> How layouts and styles are built for any front-end stack.

Mobile-first styling matches how most users arrive and produces simpler CSS. Reusing the design system's tokens keeps spacing, colour, and typography consistent and avoids the drift ad-hoc CSS introduces. Semantic tokens carry intent rather than a fixed shade, so they retheme and switch between light and dark mode automatically.

- Design **mobile-first**: base (unprefixed) styles target the smallest viewport, and larger layouts are layered on with breakpoints. Do not write desktop-first layouts.
- Use the project's existing styling system and design tokens rather than hard-coded colours, spacing, or one-off global CSS.
- Express colour through semantic tokens whenever one expresses the intent (primary, success, error, muted text, default background). Use raw colour-scale values only as a **last resort**, when no semantic token fits.
- Never edit generated token files. Change the token source and re-run the generator.
- Scope component styles and avoid leaking selectors into the global scope.
- Drive responsive behaviour with breakpoints or container queries rather than JavaScript measuring the viewport.
- Keep every control and key piece of information reachable at each width. If something is hidden on small screens, provide an equivalent there, because a feature that silently disappears is effectively missing for mobile users.
- Check every change in both light and dark mode, and at a 320 px wide viewport.

```html
<!-- avoid: desktop-first layout with a hard-coded shade -->
<div class="grid grid-cols-3 max-md:grid-cols-1" style="color: #6b7280">…</div>

<!-- prefer: mobile-first layout with a semantic token -->
<div class="grid grid-cols-1 gap-4 md:grid-cols-3 text-muted">…</div>
```

## Interaction States

> How the interface tells users what it is doing.

Users read silence as a broken page. Showing progress where content is about to change keeps them oriented and stops them acting on stale results.

- Show a loading state whenever visible content is being replaced, such as on a fetch, a filter change, or a page change. A skeleton or spinner that matches the surrounding component works well.

## Scope

This skill applies to any user-facing UI work, whatever the framework. Stack-specific conventions live in the `nuxt` and `react` skills.
