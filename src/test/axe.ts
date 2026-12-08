import axe from "axe-core";

/**
 * Fails when axe-core finds an accessibility violation under `container`, listing each
 * violation's rule id and target. `color-contrast` is off: jsdom has no layout, so axe
 * cannot measure it (token contrast is covered by `design/contrast.test.ts`).
 */
export async function expectNoAxeViolations(container: Element): Promise<void> {
  const { violations } = await axe.run(container, {
    rules: { "color-contrast": { enabled: false } },
  });
  if (violations.length === 0) return;
  const lines = violations.flatMap((v) =>
    v.nodes.map((n) => `${v.id}: ${n.target.join(" ")} (${v.help})`),
  );
  throw new Error(`${violations.length} axe violation(s):\n${lines.join("\n")}`);
}
