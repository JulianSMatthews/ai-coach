import { proxyInsightConversation } from "@/lib/insightConversationProxy";

export const GET = (request: Request) => proxyInsightConversation(request, "voice-config");
