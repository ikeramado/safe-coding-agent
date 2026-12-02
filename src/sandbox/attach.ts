import { DockerSandbox } from "./docker.ts";
import { LocalSandbox } from "./local.ts";
import type { Sandbox, SandboxSpec } from "./types.ts";

/**
 * A `Sandbox` for an already started one, without starting it. Its `start` and `stop` are
 * refused: both belong to the owner.
 */
export function attach(spec: SandboxSpec): Sandbox {
  switch (spec.kind) {
    case "local":
      return LocalSandbox.attach(spec);
    case "docker":
      return DockerSandbox.attach(spec);
    default:
      throw new Error(`sandbox: unknown spec kind: ${String((spec as { kind?: unknown }).kind)}`);
  }
}
