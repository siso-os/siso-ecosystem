// OpenRouter publishes both text and media generators in its model feed.
import { isRecord } from '../contract/contract.api.ts';

const mediaFamily = [
  /lyria|whisper|(?:^|\W)tts(?:\W|$)|speech|music|audio|suno|udio|bark|voice/,
  /sora|(?:^|\W)veo|video|kling|runway|mochi/,
  /flux|sdxl|stable-diffusion|imagen|dall-?e|qwen-image|gpt-image|midjourney|ideogram|recraft|seedream|-image(?:-|$)/,
  /image-gen|hunyuanvideo/,
  /embed|(?:^|\/)bge-|(?:^|\/)e5-|rerank/,
];

interface CatalogModel { readonly id: string; readonly architecture?: unknown; readonly pipeline_tag?: unknown }

export function selectTextModels<T extends CatalogModel>(models: readonly T[]): T[] {
  return models.filter(({ id, architecture, pipeline_tag }) => {
    if (!id.trim() || mediaFamily.some(pattern => pattern.test(id.toLowerCase()))) return false;
    if (architecture === undefined) {
      const textTags = ['text-generation', 'text2text-generation', 'image-text-to-text', 'visual-question-answering'];
      return pipeline_tag === undefined || (typeof pipeline_tag === 'string' && textTags.includes(pipeline_tag));
    }
    if (!isRecord(architecture)) return false;
    const outputs = architecture['output_modalities'];
    if (outputs !== undefined) return Array.isArray(outputs) && outputs.length > 0
      && outputs.every((m: unknown) => typeof m === 'string' && m.toLowerCase() === 'text');
    const modality = architecture['modality'];
    return typeof modality === 'string' && modality.split('->')[1]?.trim().toLowerCase() === 'text';
  });
}

// The archived radar groups and the live OpenRouter feed both retain provider ordering and costs.
export function textRoutingPicks(catalog: unknown, group: 'data' | 'freeModels' | 'cheapestSub250Per1M' = 'data') {
  const rows = isRecord(catalog) ? catalog[group] : undefined;
  if (!Array.isArray(rows)) throw new TypeError('Missing model group ' + group);
  const isModel = (row: unknown): row is Record<string, unknown> & { id: string } =>
    isRecord(row) && typeof row['id'] === 'string';
  if (!rows.every(isModel)) throw new TypeError('Model requires a provider ID');
  return selectTextModels(rows);
}
