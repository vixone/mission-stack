const MX_ID = /^[a-z0-9]+(?:-[a-z0-9]+)+(?:\.[1-9][0-9]*)*$/;

export function isMissionPlanId(value: unknown): value is string {
	return typeof value === "string" && value.length <= 128 && value === value.trim() && MX_ID.test(value);
}
