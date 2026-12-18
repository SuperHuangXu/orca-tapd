// 最小 Node 运行时类型补充（仅服务于 trusted-worker 侧，避免插件依赖外部 @types/node）

declare module 'node:child_process' {
  export interface ChildProcessWritable {
    end(chunk: string, encoding?: string): void
  }
  export interface ChildProcessReadable {
    on(event: 'data', listener: (chunk: Uint8Array | string) => void): void
  }
  export interface ChildProcess {
    stdin: ChildProcessWritable | null
    stderr: ChildProcessReadable | null
    on(event: 'error', listener: (err: Error) => void): this
    on(event: 'close', listener: (code: number | null) => void): this
  }
  export interface ExecFileOptions {
    env?: Record<string, string | undefined>
    timeout?: number
    maxBuffer?: number
    signal?: AbortSignal
    encoding?: 'utf8'
  }
  export type ExecFileException = Error & {
    code?: string | number | null
    killed?: boolean
    signal?: string | null
    stdout?: string
    stderr?: string
  }
  export function spawn(
    command: string,
    args?: readonly string[],
    options?: { stdio?: unknown }
  ): ChildProcess
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void
  ): ChildProcess
}

declare module 'node:fs' {
  export const constants: {
    readonly F_OK: number
    readonly X_OK: number
  }
  export function accessSync(path: string, mode?: number): void
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function statSync(path: string): { size: number; isFile(): boolean }
}

declare module 'node:os' {
  export function homedir(): string
}

declare module 'node:path' {
  export const delimiter: string
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
}

declare const process: {
  readonly platform: string
  readonly env: Record<string, string | undefined>
}
