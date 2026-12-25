import { ManagedIdentityCredential } from '@azure/identity';
import { BlobServiceClient } from '@azure/storage-blob';

/** The blob account, asked with the container's user-assigned identity. No key, no connection string: the account refuses both. */
export const openBlobService = (accountUrl: string, identityClientId: string): BlobServiceClient =>
  new BlobServiceClient(accountUrl, new ManagedIdentityCredential({ clientId: identityClientId }));
