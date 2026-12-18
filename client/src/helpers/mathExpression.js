// Evaluates a spreadsheet-style math expression: +, -, *, /, parentheses, and
// CEILING(x, step) / FLOOR(x, step) / ROUND(x, step), which all round to the
// nearest multiple of "step" (Excel-style), e.g. CEILING(4.42, 0.05) = 4.45.
//
// `variables` is an optional { name: value } map substituted into the expression
// before evaluation.
//
// NOTE: this file is intentionally mirrored at server/helpers/mathExpression.js.
// Tried collapsing this to one physical file (server reaching into client/src,
// since only the client's bundler restricts cross-directory imports) — Node's
// require() side works fine, but CRA's webpack requires real ES `export` syntax
// for any local sibling file and has no CommonJS-interop fallback for it (unlike
// node_modules packages), so a `module.exports`-based file fails to bundle no
// matter how it's imported (named or default). Making this genuinely shared would
// need CRACO/ejecting to relax that, or converting the server to ESM — both too
// heavy for a ~40-line helper, so keep both copies in sync by hand instead.
// Binary floating point can't represent most decimal steps exactly, so x/step lands just
// beside the whole number it should be (35.76/2/0.01 = 1787.9999999999998), and floor/ceil
// then go one step too far (FLOOR(17.88, 0.01) = 17.87). Rounding off that noise (well below
// any meaningful precision) before and after stepping fixes it.
const stripFloatNoise = (n) => Math.round(n * 1e9) / 1e9;
const toStep = (roundFn) => (x, step) => stripFloatNoise(roundFn(stripFloatNoise(x / step)) * step);
const STEP_FUNCTIONS = { __ceiling: toStep(Math.ceil), __floor: toStep(Math.floor), __round: toStep(Math.round) };

export function evaluateMathExpression(expression, variables = {}) {
  if (!expression || !expression.trim()) {
    return null;
  }

  let expr = expression.trim().replace(/^=/, '');

  for (const [name, value] of Object.entries(variables)) {
    expr = expr.replace(new RegExp(`\\b${name}\\b`, 'gi'), `(${value})`);
  }

  // Validate BEFORE substituting function names with the STEP_FUNCTIONS calls — otherwise
  // the letters in "__ceiling" etc. would fail this same check.
  const withoutFunctionNames = expr.replace(/CEILING|FLOOR|ROUND/gi, '');
  if (!/^[\d\s+\-*/().,]*$/.test(withoutFunctionNames)) {
    return null;
  }

  expr = expr
    .replace(/CEILING\(([^,]+),\s*([^)]+)\)/gi, '__ceiling(($1), ($2))')
    .replace(/FLOOR\(([^,]+),\s*([^)]+)\)/gi, '__floor(($1), ($2))')
    .replace(/ROUND\(([^,]+),\s*([^)]+)\)/gi, '__round(($1), ($2))');

  try {
    // eslint-disable-next-line no-new-func
    const result = Function(...Object.keys(STEP_FUNCTIONS), `"use strict"; return (${expr});`)(...Object.values(STEP_FUNCTIONS));
    return typeof result === 'number' && isFinite(result) ? result : null;
  }
  catch {
    return null;
  }
}
