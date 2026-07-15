/** Host-side additions applied while spawning an agent container. */
export interface VolumeMount {
  hostPath: string;
  containerPath: string;
  readonly: boolean;
}

export interface ContainerContribution {
  mounts?: VolumeMount[];
  env?: Record<string, string>;
  blockedHosts?: string[];
}
