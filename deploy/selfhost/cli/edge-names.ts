import { servedHosts } from '../../edge/matrix.mjs';

/**
 * Every DNS name the edge serves for a domain, from the edge matrix (the one source: the Caddyfile renderer uses the same function). The browser-facing leaf certificate carries exactly these, so a
 * name the edge starts to serve is a name its certificate is renewed for, and the list is never typed a second time (R1 S-6).
 */
export const edgeServedNames = (domain: string): string[] => servedHosts(domain);
