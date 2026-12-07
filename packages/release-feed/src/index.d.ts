export declare const PLATFORMS: string[];
export interface PlatformAsset { url: string; sha256: string; signature: string }
export interface Release { version: string; channel: 'stable' | 'beta'; published_at?: string; notes_url?: string; min_cli_version?: string; factory_release?: string; config_schema?: number; platforms: Record<string, PlatformAsset> }
export interface Feed { schema: 1; product?: string; generated_at?: string; channels?: Record<string, string>; releases: Release[] }
export declare function currentPlatform(p?: string, a?: string): string;
export declare function compareVersions(a: string, b: string): number;
export declare function satisfies(v: string, range?: string): boolean;
export declare function validateFeed(feed: unknown): string[];
export declare function selectUpdate(feed: Feed, o: { current: string; channel?: 'stable' | 'beta'; platform?: string }): Release | undefined;
export declare function verifyMinisign(message: Uint8Array | string, signatureText: string, publicKeys: string | string[]): string;
export declare function verifyArtifact(buf: Uint8Array, asset: PlatformAsset, publicKeys: string | string[]): string;
export declare function sha256Hex(buf: Uint8Array | string): string;
export declare function generateKeyPair(): { publicKey: string; secretKey: string };
export declare function signMinisign(message: Uint8Array | string, secretKey: string, trustedComment?: string): string;
