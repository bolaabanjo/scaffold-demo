import { cencori } from 'cencori';
import { cencoriConfig, type Tier } from '@/cencori.config';
import { convertToModelMessages, streamText, stepCountIs, wrapLanguageModel, type UIMessage } from 'ai';
import { getSubscription } from '@/lib/db';
import { tools } from '@/lib/tools';
import { detectInjection } from '@/lib/sanitize';
import { cencoriToolResultMiddleware } from '@/lib/cencori-middleware';

function pickModel(tier: Tier): string {
    const models = cencoriConfig.tiers[tier].models;
    return models[Math.floor(Math.random() * models.length)];
}

function messageText(message: UIMessage | undefined): string {
    if (!message) return '';
    return (message.parts || [])
        .map((part) => (part.type === 'text' ? part.text || '' : ''))
        .join(' ');
}

// Cencori needs to know which customer each request is for (the project
// charges its customers). Use the wallet address when one is connected;
// otherwise give each browser its own random ID in a cookie.
const USER_COOKIE = 'cencori_uid';

function currentUser(req: Request, walletAddress?: string): { id: string; setCookie: boolean } {
    if (walletAddress && /^0x[0-9a-fA-F]{40}$/.test(walletAddress)) {
        return { id: walletAddress.toLowerCase(), setCookie: false };
    }
    const match = (req.headers.get('cookie') || '').match(/(?:^|;\s*)cencori_uid=([A-Za-z0-9-]{8,64})/);
    if (match) return { id: match[1], setCookie: false };
    return { id: crypto.randomUUID(), setCookie: true };
}

export async function POST(req: Request) {
    let messages: UIMessage[];
    try {
        const body = await req.json();
        if (!Array.isArray(body?.messages)) {
            return Response.json({ error: 'Invalid request body' }, { status: 400 });
        }
        messages = body.messages;
    } catch {
        return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const lastUserMessage = [...messages].reverse().find((m) => m.role === 'user');

    // Server-side input safety — authoritative injection check (the client
    // performs the same check for UX, but this is the enforcement point).
    const injection = detectInjection(messageText(lastUserMessage));
    if (injection.blocked) {
        return Response.json(
            { error: `Blocked for security: ${injection.reason}`, code: 'input_blocked' },
            { status: 400 },
        );
    }

    const metadata = (lastUserMessage?.metadata as { tier?: Tier; walletAddress?: string }) || {};
    const tier = metadata.tier || 'standard';

    if (tier === 'pro') {
        const walletAddress = metadata.walletAddress;
        if (!walletAddress) {
            return Response.json({ error: 'Connect wallet to use Pro' }, { status: 402 });
        }

        const subscription = getSubscription(walletAddress);
        if (!subscription) {
            return Response.json(
                { error: 'Active subscription required for Pro', code: 'subscription_expired' },
                { status: 402 },
            );
        }
    }

    const selectedModel = pickModel(tier);
    const user = currentUser(req, metadata.walletAddress);

    const model = wrapLanguageModel({
        model: cencori(selectedModel, { userId: user.id }),
        middleware: cencoriToolResultMiddleware,
    });

    const result = streamText({
        model,
        system: cencoriConfig.systemPrompt,
        messages: await convertToModelMessages(messages),
        ...(cencoriConfig.tiers[tier].tools
            ? {
                  tools,
                  stopWhen: stepCountIs(5),
                  // Hard guardrail: small models (e.g. llama-8B) ignore the "call once"
                  // prompt and loop on tools without ever answering. After the first step,
                  // disable tool calls so the model MUST produce a text answer from the
                  // tool results it already has.
                  prepareStep: ({ stepNumber }) => {
                      if (stepNumber > 0) {
                          return { toolChoice: 'none' };
                      }
                      return {};
                  },
              }
            : {}),
        temperature: cencoriConfig.temperature,
        maxOutputTokens: cencoriConfig.maxTokens,
        onError({ error }) {
            // Log the real error server-side (AI SDK masks it on the client by default).
            console.error('[chat] streamText error:', error);
        },
    });

    return result.toUIMessageStreamResponse({
        headers: user.setCookie
            ? { 'Set-Cookie': `${USER_COOKIE}=${user.id}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000` }
            : undefined,
        // Surface the real error message to the client instead of "An error occurred."
        onError(error) {
            console.error('[chat] stream response error:', error);
            if (error == null) return 'Unknown error';
            if (typeof error === 'string') return error;
            if (error instanceof Error) return error.message;
            return JSON.stringify(error);
        },
    });
}
