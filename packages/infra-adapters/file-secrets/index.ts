// The hardened file reader lives in its own package (`@prometheus/secrets-file`) so a process that needs only its secrets (the web-ssr image) does not carry every vendor SDK of this package.
// This subpath stays, unchanged for every importer.
export * from '@prometheus/secrets-file';
