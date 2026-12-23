
export interface SerializedProp {
  kind: string;
  fingerprint: string;
  preview?: unknown;
  objectId?: number;
}

export interface ComponentInstance {
  id: number;
  name: string;
  parentId: number | null;
  fiberTag: number;
  source?: {
    fileName?: string;
    lineNumber?: number;
    columnNumber?: number;
  };
  props: Record<string, SerializedProp>;
}

export interface FiberCommitDump {
  timestamp: string;
  testName: string | null;
  testPath: string | null;
  rendererId: number;
  commitNumber: number;
  components: ComponentInstance[];
}
