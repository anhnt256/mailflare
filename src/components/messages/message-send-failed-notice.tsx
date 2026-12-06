"use client";

import { Alert } from "@/design-system";
import { useLanguage } from "@/components/language-provider";
import { cn } from "@/lib/utils";

/**
 * "Not sent" state for an outbound message the provider refused. Without it
 * the thread renders a failed message exactly like a delivered one, so the
 * sender never learns the mail did not go out. The error is the provider's
 * own message, so it is shown as-is, untranslated.
 */
export function MessageSendFailedNotice({ error, className }: { error?: string | null; className?: string }) {
	const { t } = useLanguage();
	return (
		<div role="alert" className={cn("mb-3", className)}>
			<Alert tone="danger">
				<p className="font-medium">{t("compose.error.sendFailed")}</p>
				{error && <p className="mt-1 break-words">{error}</p>}
			</Alert>
		</div>
	);
}
