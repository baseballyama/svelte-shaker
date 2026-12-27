import { demoStates } from '$lib/demo';

export const load = async () => ({ states: await demoStates() });
