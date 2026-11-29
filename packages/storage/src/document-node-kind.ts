/** Decode the two canonical Git modes at the storage representation boundary. */
export function documentNodeKind(mode: "100644" | "120000"): "file" | "symbolic-link" {
  return mode === "120000" ? "symbolic-link" : "file";
}

/** Document projections carry the legacy link representation through their media type. */
export function projectedDocumentMode(mediaType: string): "100644" | "120000" {
  return mediaType === "application/vnd.harness.symbolic-link" ? "120000" : "100644";
}
