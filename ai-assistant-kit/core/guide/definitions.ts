import type { GuideDef } from './types.ts';

/**
 * Default baseline guides registered by the core kit (100% app-agnostic).
 * Application-specific guides are registered automatically from `adapter.guideFlows`
 * via `registerAdapterGuideFlows(...)`.
 */
export const AUTHORED_GUIDES: GuideDef[] = [
  {
    guideId: 'public.login',
    title: {
      en: 'Log in to your account',
      ml: 'നിങ്ങളുടെ അക്കൗണ്ടിലേക്ക് ലോഗിൻ ചെയ്യുക',
    },
    summary: {
      en: 'Walks through entering your account email or ID, password, and signing in securely.',
      ml: 'നിങ്ങളുടെ ഇമെയിലും പാസ്‌വേഡും നൽകി സുരക്ഷിതമായി ലോഗിൻ ചെയ്യുക.',
    },
    keywords: ['login', 'log in', 'sign in', 'signin', 'account', 'ലോഗിൻ'],
    roles: 'public',
    startRoute: '/login',
    steps: [
      {
        stepId: 'enter-email',
        route: '/login',
        target: {
          guideId: 'login-email',
          fallbacks: ['input[type="email"]', 'input[name="email"]', 'input[name="username"]'],
        },
        instruction: {
          en: 'Enter your registered email address or user ID.',
          ml: 'നിങ്ങളുടെ രജിസ്റ്റർ ചെയ്ത ഇമെയിൽ അല്ലെങ്കിൽ യൂസർ ഐഡി നൽകുക.',
        },
        action: 'type',
        completeWhen: { type: 'valueFilled', minLength: 3 },
      },
      {
        stepId: 'enter-password',
        route: '/login',
        target: {
          guideId: 'login-password',
          fallbacks: ['input[type="password"]'],
        },
        instruction: {
          en: 'Enter your password safely (avatar eyes close automatically for privacy).',
          ml: 'നിങ്ങളുടെ പാസ്‌വേഡ് നൽകുക.',
        },
        action: 'type',
        sensitive: true,
        completeWhen: { type: 'valueFilled', minLength: 4 },
      },
      {
        stepId: 'submit-login',
        route: '/login',
        target: {
          guideId: 'login-submit',
          fallbacks: ['button[type="submit"]'],
        },
        instruction: {
          en: 'Click Sign In to open your workspace.',
          ml: 'തുടരാൻ സൈൻ ഇൻ ക്ലിക്ക് ചെയ്യുക.',
        },
        action: 'click',
        completeWhen: { type: 'routeChanged', to: '/' },
      },
    ],
    completion: {
      message: {
        en: 'You are signed in and ready to explore the app.',
        ml: 'നിങ്ങൾ വിജയകരമായി ലോഗിൻ ചെയ്തിരിക്കുന്നു.',
      },
    },
  },
];

const ADAPTER_GUIDES_REGISTRY = new Map<string, GuideDef[]>();

export interface AdapterFlowInput {
  id: string;
  title: string;
  triggerPhrases: string[];
  roles: string[];
  steps: Array<{
    id: string;
    route: string;
    selector: string;
    instructionEn: string;
    instructionMl?: string;
    completionCondition: 'click' | 'input' | 'route_change' | 'submit' | 'manual';
    expectedRoute?: string;
    sensitive?: boolean;
  }>;
}

export function registerAdapterGuideFlows(appId: string, flows: AdapterFlowInput[]): void {
  const mapped: GuideDef[] = flows.map((flow) => ({
    guideId: flow.id,
    title: { en: flow.title, ml: flow.title },
    summary: { en: flow.title, ml: flow.title },
    keywords: flow.triggerPhrases || [],
    roles: flow.roles.some((r) => r.toLowerCase() === 'public')
      ? 'public'
      : flow.roles.map((r) => r.toUpperCase()),
    startRoute: flow.steps[0]?.route || '/',
    steps: flow.steps.map((s) => ({
      stepId: s.id,
      route: s.route,
      target: {
        guideId: s.selector.replace(/^\[data-guide-id=["']?|["']?\]$/g, ''),
        fallbacks: [s.selector],
      },
      instruction: {
        en: s.instructionEn,
        ml: s.instructionMl || s.instructionEn,
      },
      action: s.completionCondition === 'input' ? ('type' as const) : ('click' as const),
      sensitive: s.sensitive,
      completeWhen:
        s.completionCondition === 'input'
          ? { type: 'valueFilled' as const, minLength: 1 }
          : s.completionCondition === 'route_change'
            ? { type: 'routeChanged' as const, to: s.expectedRoute || '/' }
            : { type: 'click' as const },
    })),
    completion: {
      message: {
        en: `Completed "${flow.title}".`,
        ml: `${flow.title} പൂർത്തിയായി.`,
      },
    },
  }));
  ADAPTER_GUIDES_REGISTRY.set(appId, mapped);
}

export function getAllRegisteredGuides(appId?: string): GuideDef[] {
  const dynamic = appId ? ADAPTER_GUIDES_REGISTRY.get(appId) || [] : Array.from(ADAPTER_GUIDES_REGISTRY.values()).flat();
  const byId = new Map<string, GuideDef>();
  for (const g of AUTHORED_GUIDES) byId.set(g.guideId, g);
  for (const g of dynamic) byId.set(g.guideId, g);
  return Array.from(byId.values());
}
