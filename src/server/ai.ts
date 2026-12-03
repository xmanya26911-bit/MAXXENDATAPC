import { GoogleGenAI, Type } from '@google/genai';

export interface AiMetadataResult {
  category: string;
  caption: string;
  tags: string[];
}

export async function generateMediaAiMetadata(
  imageBuffer: Buffer,
  mimeType: string,
  filename: string
): Promise<AiMetadataResult> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is not configured. Add it in Settings > Secrets to use AI metadata tagging.'
    );
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const supportedImageMime = mimeType.startsWith('image/') ? mimeType : 'image/jpeg';

  const response = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents: {
      parts: [
        {
          inlineData: {
            mimeType: supportedImageMime,
            data: imageBuffer.toString('base64'),
          },
        },
        {
          text: `Analyze this vault media asset ("${filename}") and categorize it for private photo/video indexing. Return a concise category (1-2 words), a crisp 1-sentence caption, and 4 to 6 searchable lowercase tags.`,
        },
      ],
    },
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          category: {
            type: Type.STRING,
            description: 'Short 1-2 word category like Landscape, Street, Architecture, Hardware, Portrait',
          },
          caption: {
            type: Type.STRING,
            description: 'Concise 1-sentence description of the scene or subject',
          },
          tags: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: '4 to 6 concise lowercase search tags',
          },
        },
        required: ['category', 'caption', 'tags'],
      },
    },
  });

  const rawText = (response.text ?? '').trim();
  if (!rawText) {
    throw new Error('Gemini returned an empty metadata response.');
  }

  const parsed = JSON.parse(rawText) as Partial<AiMetadataResult>;
  return {
    category: parsed.category || 'Archive',
    caption: parsed.caption || `Indexed media asset ${filename}`,
    tags: Array.isArray(parsed.tags)
      ? parsed.tags.map((t) => String(t).toLowerCase().trim()).filter(Boolean).slice(0, 8)
      : [],
  };
}
