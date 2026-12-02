import { proxyInsightConversation } from "@/lib/insightConversationProxy";

export const POST = (request: Request) => proxyInsightConversation(request, "conversation");
