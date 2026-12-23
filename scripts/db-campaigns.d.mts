/** Runs one statement and returns psql's unaligned text output. */
export type CampaignQuery = (sql: string) => string;
export declare const OVERSOLD_SQL: string;
export declare function assertNoCampaignOversold(query: CampaignQuery): void;
export declare function assertT8Campaigns(query: CampaignQuery): void;
