export declare const INFRA_COMMANDS: Set<string>;
export declare const USAGE: string;
export declare function run(argv: string[], io?: { stdout?: { write(t: string): unknown }; stderr?: { write(t: string): unknown }; version?: string; stdin?: NodeJS.ReadableStream & { isTTY?: boolean } }): Promise<number>;
export declare function updateNotice(version: string, write?: (t: string) => void): Promise<void>;
