/** Source map document as emitted by esbuild. */
export interface RawSourceMap {
    version: number
    sources: string[]
    names: string[]
    mappings: string
    sourcesContent?: (string | null)[]
    [key: string]: unknown
}

/** Summary of one source map filter run. */
export interface SourceMapFilterStats {
    sourcesBefore: number
    sourcesAfter: number
    mappingsBytesBefore: number
    mappingsBytesAfter: number
    keptSegments: number
    droppedSegments: number
}

/** Whether a source map entry belongs to the project's own sources. */
export declare function isProjectSource(source: string): boolean

/** Return a copy of the map that keeps only mappings accepted by the predicate. */
export declare function filterSourceMap(
    map: RawSourceMap,
    keepSource?: (source: string) => boolean,
): { map: RawSourceMap; stats: SourceMapFilterStats }

/** Rewrite one emitted `.map` file in place with only project source mappings. */
export declare function filterSourceMapFile(mapPath: string, keepSource?: (source: string) => boolean): SourceMapFilterStats
