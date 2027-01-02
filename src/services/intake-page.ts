import {createHash} from "node:crypto";
import {readQuestionAsset} from "./question-asset-storage";

// A single uploaded image may also be its own page raster. Storage
// deduplicates by bytes, so its original asset kind survives both uses.
export async function readIntakePage(id: string) {
  const {asset,buffer} = await readQuestionAsset(id);
  if (!["page_raster", "source_material"].includes(asset.assetKind) || !asset.mimeType.startsWith("image/") ||
      createHash("sha256").update(buffer).digest("hex") !== asset.sha256)
    throw Error("原页不可用");
  return buffer;
}
