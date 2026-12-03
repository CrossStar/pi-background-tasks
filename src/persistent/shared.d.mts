export function replaceLegacyDaemon(directory: string, originalError: unknown): Promise<void>;
export function requireMonitorCapability(capabilities: unknown, attach: {kind?: string} | undefined): void;
export function serviceRoot(): string;
export const root: string;
export function privateDir(directory: string): void;
export function endpoint(key: string, directory?: string): string;
export function rpc(address: string, method: string, params: unknown, directory?: string, version?: number, timeoutMs?: number): Promise<unknown>;
export const TAIL_BYTES: number;
export function capturedOutputLimit(cap: number): number;
export function createOutputCapture(cap: number, file: string, write: (data: Buffer) => void): {
 readonly truncated: boolean;
 readonly diagnostic: string | undefined;
 readonly tailError: string | undefined;
 output(data: Buffer): void;
 finish(): void;
};
