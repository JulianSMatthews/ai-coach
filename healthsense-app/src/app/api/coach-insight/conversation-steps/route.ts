import { proxyInsightConversation } from "@/lib/insightConversationProxy";

export const GET = (request: Request) => proxyInsightConversation(request, "conversation-steps");
