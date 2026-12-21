import DodoPayments from "dodopayments";

type DodoEnv = Pick<
	Env,
	"DODO_PAYMENTS_API_KEY" | "DODO_PAYMENTS_WEBHOOK_KEY" | "DODO_PAYMENTS_ENVIRONMENT"
>;

export interface CheckoutInput {
	productId: string;
	email: string;
	accountId: string;
	returnUrl: string;
}

function environment(env: DodoEnv): "test_mode" | "live_mode" {
	const name: string = env.DODO_PAYMENTS_ENVIRONMENT;
	return name === "live_mode" ? "live_mode" : "test_mode";
}

function client(env: DodoEnv): DodoPayments {
	return new DodoPayments({
		bearerToken: env.DODO_PAYMENTS_API_KEY,
		webhookKey: env.DODO_PAYMENTS_WEBHOOK_KEY,
		environment: environment(env),
	});
}

export const dodo = {
	async createCheckoutSession(env: DodoEnv, input: CheckoutInput): Promise<string> {
		const session = await client(env).checkoutSessions.create({
			product_cart: [{ product_id: input.productId, quantity: 1 }],
			customer: { email: input.email },
			metadata: { account_id: input.accountId },
			return_url: input.returnUrl,
		});
		if (!session.checkout_url) throw new Error("Dodo checkout session did not return a checkout_url");
		return session.checkout_url;
	},
	verifyWebhook(env: DodoEnv, rawBody: string, headers: Record<string, string>) {
		return client(env).webhooks.unwrap(rawBody, { headers, key: env.DODO_PAYMENTS_WEBHOOK_KEY });
	},
};
