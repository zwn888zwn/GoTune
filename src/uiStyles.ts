// Use the workbench palette for controls. Profile graphs retain their data colors.
export const controlStyles = `
  :root {
    --gt-line: var(--vscode-contrastBorder, var(--vscode-panel-border, #80808044));
    --gt-surface: var(--vscode-sideBar-background, var(--vscode-editor-background));
    --gt-text: var(--vscode-foreground);
    --gt-accent: var(--vscode-focusBorder);
  }
  body { font-family:var(--vscode-font-family); font-size:var(--vscode-font-size,13px); }
  h1 { font-size:18px; font-weight:600; line-height:1.4; }
  h2 { font-size:14px; font-weight:600; }
  button,select,input,textarea { font-family:inherit; font-size:12px; accent-color:var(--vscode-button-background); }
  button,select,input:not([type=checkbox],[type=radio],[type=range]),textarea {
    box-sizing:border-box; border-radius:6px; min-height:26px;
  }
  button:enabled { cursor:pointer; }
  button:disabled { opacity:.55; cursor:default; }
  :is(button,select,input,textarea,a,[tabindex]):focus-visible {
    outline:1px solid var(--gt-accent); outline-offset:1px;
  }
  select { padding:4px 8px; color:var(--vscode-dropdown-foreground);
    background:var(--vscode-dropdown-background); border:1px solid var(--vscode-dropdown-border,var(--gt-line)); }
  .card { border:1px solid var(--gt-line); background:var(--gt-surface); border-radius:8px; }
  .toolbar { gap:6px; background:var(--gt-surface); border-color:var(--gt-line); }
  .tabs { gap:4px; }
  .tabs :is(.tab,button) { color:var(--gt-text); background:transparent; border-radius:6px; }
  .tabs :is(.tab,button):hover, .tool:not(.primary):hover { background:var(--vscode-toolbar-hoverBackground); }
  .tabs :is(.tab,button).active {
    color:var(--vscode-inputOption-activeForeground,var(--gt-text));
    background:var(--vscode-inputOption-activeBackground,var(--vscode-list-activeSelectionBackground));
    box-shadow:inset 0 0 0 1px var(--vscode-inputOption-activeBorder,var(--gt-accent));
  }
  .tool.primary:enabled:hover,.actions button[data-command]:enabled:not(.secondary):hover { background:var(--vscode-button-hoverBackground); }
  .search { padding:4px 8px; border:1px solid var(--vscode-input-border,var(--gt-line)); }
  .tree-row.selected { outline:1px solid var(--vscode-contrastActiveBorder,transparent); outline-offset:-1px; }
  .value,.metric,td { font-variant-numeric:tabular-nums; }
  .graph-tools button,.search-nav button { border-radius:5px; }
  @media (forced-colors:active) { .tabs .active,button { outline:1px solid ButtonText; } }
`;
