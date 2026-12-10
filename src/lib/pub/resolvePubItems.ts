import type { CollectionEntry } from "astro:content";
import type { PubItems, PubStationId, PubVesselKind } from "./types";

type Item = Pick<CollectionEntry<"collectionItems">, "id" | "data">;
const defaultVessels: Record<PubStationId, PubVesselKind> = { tap: "tap", fridge: "bottle", board: "glass" };

export function resolvePubItems(entries: readonly Item[]): PubItems {
    const stations: PubItems = { tap: [], fridge: [], board: [] };
    const ordered = [...entries].sort((a, b) => a.data.order - b.data.order || a.id.localeCompare(b.id, "en"));

    for (const { id, data } of ordered) {
        const { title, maker, image, imageFit, crop, facts, summary, sources, pub } = data;
        const inferredStation = image ? (imageFit === "badge" ? "tap" : "fridge") : "board";
        const station = pub?.station ?? inferredStation;
        const artwork = pub?.texture ? { src: pub.texture.src } : image && { src: image.src, crop };

        stations[station].push({
            id,
            title,
            maker,
            facts,
            summary,
            sources,
            station,
            vessel: pub?.vessel ?? defaultVessels[station],
            artwork,
            bodyColor: pub?.bodyColor,
            accentColor: pub?.accentColor,
            liquidColor: pub?.liquidColor,
            canSize: pub?.canSize,
        });
    }

    return stations;
}
