import type { AstroIntegration } from 'astro';

export declare const PAY_BUDGET_GZ_BYTES: number;
export declare function measurePayShell(dir: string): {
  files: { file: string; gz: number }[];
  totalGz: number;
};
export declare function payBudgetGate(): AstroIntegration;
