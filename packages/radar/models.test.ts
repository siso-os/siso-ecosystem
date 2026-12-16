import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectTextModels, textRoutingPicks } from './models.api.ts';

test('media generators cannot win text routing with an inflated context or a text declaration', () => {
  const text = { id: 'example/coder', context: 100 };
  const vision = { id: 'example/vision', architecture: { modality: 'image+text->text' } };
  const media = ['google/lyria-3-pro-preview', 'example/gpt-image', 'example/veo-3'].map(id => ({
    id, context: 1000000, architecture: { output_modalities: ['text'] },
  }));
  assert.deepEqual(selectTextModels([...media, { id: 'unknown/new', architecture: { output_modalities: ['audio'] } },
    { id: 'example/synth', pipeline_tag: 'text-to-audio' },
    { id: 'unknown/painter', architecture: { modality: 'text->image' } }, text, vision]), [text, vision]);
});

test('OpenRouter candidates retain context and price after modality filtering', () => {
  const writer = { id: 'example/writer', architecture: { output_modalities: ['text'] }, context: 999, cost: 3 };
  const catalog = { data: [{ id: 'google/lyria-3-clip-preview', context: 1000000 }, writer] };
  assert.deepEqual(textRoutingPicks(catalog), [writer]);
  assert.throws(() => textRoutingPicks({ data: [{}] }), /provider ID/);
});
