// Tabby derives --body-bg from the active terminal scheme, including vibrancy.
// Paint it once. Stacking translucent backgrounds changes the resulting RGB.
export const WORKSPACE_SURFACES = `
arw-preview ::selection, arw-editor :not(.cm-editor *)::selection {
    background-color: var(--arw-selection,#88888888);
}
body:not([data-liquid-glass-theme]) app-root .arw-tree-layout {
    --arw-pane-radius: 12px;
    background: var(--body-bg,var(--theme-bg,#23262d)) !important;
}
body:not([data-liquid-glass-theme]) app-root .arw-tree-layout :is(
    .arw-tree-host,.content-tab-active,tab-body,arw-editor,arw-preview,.arw-ai-header
) {
    background-color: transparent !important;
}
/* Tabby dims the entire inactive split, including the terminal canvas. */
body:not([data-liquid-glass-theme]) app-root .arw-tree-layout split-tab > .child:not(.minimized) {
    opacity: 1 !important;
}
/* An inset outline keeps rounded edges visible against the same background. */
body:not([data-liquid-glass-theme]) app-root .arw-tree-layout :is(.arw-tree-host, split-tab > .child:not(.minimized)) {
    border-radius: var(--arw-pane-radius);
    overflow: hidden;
    outline: 1px solid color-mix(in srgb,currentColor 14%,transparent);
    outline-offset: -1px;
}
/* Only shorten the visible line so the full divider remains draggable. */
body:not([data-liquid-glass-theme]) app-root .arw-tree-layout split-tab > split-tab-spanner.h::after {
    top: var(--arw-pane-radius);
    bottom: var(--arw-pane-radius);
}
body:not([data-liquid-glass-theme]) app-root .arw-tree-layout split-tab > split-tab-spanner.v::after {
    left: var(--arw-pane-radius);
    right: var(--arw-pane-radius);
}
body:not([data-liquid-glass-theme]) app-root .tabs > tab-header {
    border-radius: 12px !important;
    background-color: color-mix(in srgb,currentColor 5%,var(--body-bg,#23262d)) !important;
    overflow: hidden;
}
body:not([data-liquid-glass-theme]) app-root .tabs > tab-header:is(.active,:hover) {
    background-color: var(--body-bg,#23262d) !important;
    outline: 1px solid color-mix(in srgb,currentColor 20%,transparent);
    outline-offset: -1px;
}
.arw-tree-layout :is(.project-row,.file-row,.host-row,.git-change,.activity-entry,.upload-status,
    .git-setup-form,.error,.workspace-switch-notice,.directory-bar,.current-directory,
    .text-search,.arw-ai-header,button,input,select,textarea,.cm-selectionBackground,
    .cm-activeLine,.cm-matchingBracket,.cm-selectionMatch,.cm-searchMatch) {
    border-radius: 6px;
}
.arw-tree-layout :is(arw-editor,arw-preview) {
    border-radius: var(--arw-pane-radius,12px);
}
`
