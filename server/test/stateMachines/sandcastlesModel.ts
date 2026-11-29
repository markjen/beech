// The reference model for sandcastle designs: specs/tla/Sandcastles.tla
// with Fixed = TRUE (docs/STATE_MACHINES.md). One player; a design is an
// opaque value, keyed by its name (names are unique per player, so the
// name is the design's identity, as the server's id is). Each method
// returns the status the server should answer.
export class SandcastlesModel {
  designs = new Map<string, unknown>();
  constructor(readonly limit: number) {}

  /** SaveCheck + SaveWrite (Fixed = TRUE): 201 made, 200 overwritten, 409 at the limit */
  save(name: string, design: unknown): number {
    if (this.designs.has(name)) {
      this.designs.set(name, design);
      return 200;
    }
    if (this.designs.size >= this.limit) return 409;
    this.designs.set(name, design);
    return 201;
  }

  delete(name: string) {
    this.designs.delete(name);
  }

  /** the spec's invariants */
  check(): string[] {
    const bad: string[] = [];
    if (this.designs.size > this.limit) bad.push('NamedWithinLimit');
    return bad;
  }
}
