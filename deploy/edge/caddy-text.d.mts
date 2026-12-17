export const indent: (lines: string[], depth?: number) => string[];
export const quote: (value: string) => string;
export const patterns: (rule: { exact?: string[]; prefix?: string[] }) => string[];
