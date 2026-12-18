# DESIGN.md — Bytellia (Signal Ink)

> Direction for every Bytellia website and product. The antislop skills in
> `.agents/skills/` are the filter; this file is the direction. Load both
> before generating, editing, or reviewing UI or user-facing copy.
> Source of truth for tokens: `brand/tokens.css` in the bytellia-website repo
> (mirrored in the brand pack). If this file and tokens.css disagree, tokens.css wins.

## Identity

- Bytellia is a three-person software team in Bhakkar, Pakistan: Abdul Rasheed
  Talal, Ali Raza, and Muhammad Imran — **all three are co-founders; there is
  no solo founder.** Never title one person "Founder" alone.
- Tagline: **Small tools, made properly.** Handle: @bytelliahq. Domain:
  bytellia.com. Email: hello@bytellia.com.
- Voice: plain, specific, honest about size. Say what the thing does, who it
  is for, and what it costs. No invented clients, testimonials, user counts,
  ratings, or stats. Numbers only when real and checkable (e.g. QuickCards
  template/occasion counts from the live catalog).
- The work is the loud part. Design stays quiet.

## Colour — ink, paper, one signal

Monochrome first, one lime accent used sparingly to mark what is live,
active, or important. No gradients as decoration, no second accent hue.

| Token | Light | Dark | Rule |
|---|---|---|---|
| --bg | #FAFAF9 | #0A0A0A | page background |
| --surface | #FFFFFF | #171717 | cards/panels |
| --text | #0A0A0A | #FAFAF9 | body text (~19:1) |
| --muted | #525252 | #A3A3A3 | secondary text (AA) |
| --primary | #0A0A0A | #FAFAF9 | primary buttons/key UI |
| --on-primary | #FAFAF9 | #0A0A0A | text on --primary; buttons MUST use this |
| --signal | #65A30D | #A3E635 | lime; light value is large/UI/decorative only, never body text |
| --signal-text | #3F6212 | #A3E635 | lime-family text on light (AA) |
| --on-signal | #0A0A0A | #0A0A0A | ink text on lime fill, always; white on lime fails AA, never |
| --border | #E7E5E4 | #262626 | hairlines do the separation work |

Hard rules:
- Ink-on-lime always. White text on lime is banned (3.1:1).
- Primary button text is --on-primary, never --muted/--text inherited from nav
  or link styles (scope nav styles with `:not(.btn)`).
- Every text/background pair meets WCAG AA in BOTH themes. Check, do not eyeball.
- Event/product theming may tint accents temporarily; it never replaces the
  ink/paper base or the lime signal in chrome (header/footer/buttons).

## Typography

- Geist Sans for headings and body; Geist Mono for labels, numbers, code;
  Noto Nastaliq Urdu for Urdu (line-height 2.2). All OFL. Inter is the fallback.
- Wordmark: lowercase **bytellia**, Geist SemiBold 600, tracking -0.03em.
  Prose may capitalise Bytellia; the logo never does, and never adds ".com".
- Scale: 1.25 major third on 16px (12/14/16/18/20/24/30/36/48/60).
  Body line-height 1.6, headings 1.1-1.3. Weight 600 for headings; 700 sparingly.
- Uppercase only for short mono labels with 0.12em tracking.

## Shape, spacing, layout

- Radius echoes the logo blocks: 4px inputs/chips, 8px buttons, 12px cards,
  16px large panels, full only for avatars/signal dots. Not pill-soft.
- 4px spacing base. Container 72rem, prose 42rem.
- Hairline borders over shadows; shadows soft and neutral when used.
- Logo: stem + two stacked byte-blocks, top block offset and lit lime.
  Clear space = stem width. Min lockup 88px, icon 16px. Never recolour,
  rotate, stretch, outline, or add shadow/gradient to the mark.

## Interaction and accessibility

- Visible focus ring (--focus-ring) on every interactive element; never
  remove outlines. Real buttons/links/labels, named icon controls.
- Tap targets at least 44px; layouts collapse without horizontal scroll;
  check on a real phone width, not only desktop.
- Respect prefers-reduced-motion and prefers-color-scheme; theme toggle persists.
- Loading, empty, error, and disabled states are designed, not left default.
- No dead controls, no placeholder links, no fake dashboards or terminals.

## Copy rules

- Specific over superlative. "600+ free templates across 34 occasions" beats
  "the ultimate card experience". No "revolutionary", "seamless", "elevate",
  "unlock", "next-gen" filler.
- No emoji as bullets, headings, or decoration in product UI. Icons are drawn
  (inline SVG) and consistent, or absent.
- Sentence case headings. Short paragraphs. One idea per section.
- Prices, limits, and privacy behaviour stated plainly where relevant
  (e.g. Web PDF: files stay in the browser).

## Consistency across products

Every Bytellia product uses these tokens, type, logo, and copy rules, so a
user moving between bytellia.com, QuickCards, Web PDF, and future tools sees
one company. Product character lives inside the product surface (card artwork,
event scenes), not in competing chrome. New product? Start from tokens.css +
this file + the antislop skills; do not invent a new palette.

## This repo: MediCore (final-year hospital system)

Clinical clarity outranks brand expression: dense, scannable, unambiguous UI
for hospital staff. Signal Ink tokens and Geist apply to chrome; status colours
for clinical states (e.g. lab/prescription/billing states) must stay distinct
and never rely on colour alone. No marketing copy inside the app. Spec-first
process in docs/ still governs; this file governs presentation only.
