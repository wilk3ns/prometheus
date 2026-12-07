/** One definition of "whole second" for every clock that crosses SQL <-> TS (H-01, A-2). Floor, never round. */
export const epochSeconds = (d: Date): number => Math.floor(d.getTime() / 1000);
export const toWholeSecond = (d: Date): Date => new Date(epochSeconds(d) * 1000);
