import { Link } from 'react-router-dom';
import { Badge, Card } from '../components/ui/Primitives';
import { useSessionQuery } from '../lib/queries';

const PLATFORM_TIERS = [
  {
    tier: 'Tier 1 · Available now',
    title: 'Accounts & Project Workspace',
    description:
      'Create a developer account, authenticate with revocable sessions, and organize applications as owned projects.',
    status: 'available' as const,
  },
  {
    tier: 'Tier 2 · Planned',
    title: 'Trusted GitHub Repository Connection',
    description:
      'Link verified GitHub repositories and branches to projects with explicit repository metadata.',
    status: 'planned' as const,
  },
  {
    tier: 'Tier 3 · Planned',
    title: 'Queued Container Builds & Local Deployments',
    description:
      'Execute isolated worker builds backed by Redis/BullMQ and verify containers locally.',
    status: 'planned' as const,
  },
  {
    tier: 'Tier 4 · Planned',
    title: 'AWS Infrastructure Provisioning',
    description:
      'Manage repeatable AWS infrastructure workflows through Terraform with isolated worker permissions.',
    status: 'planned' as const,
  },
  {
    tier: 'Tier 5 · Planned',
    title: 'Automated Delivery & Verification',
    description:
      'Run repeatable CI/CD pipelines, health checks, and controlled rollouts across environments.',
    status: 'planned' as const,
  },
];

export function LandingPage() {
  const sessionQuery = useSessionQuery();
  const user = sessionQuery.data?.user ?? null;

  return (
    <div className="mx-auto max-w-5xl px-4 py-10 sm:px-6 sm:py-14">
      <section className="max-w-3xl space-y-5">
        <Badge tone="accent">Self-service application delivery</Badge>
        <h1 className="text-3xl font-bold tracking-tight text-ink sm:text-4xl">
          DeployForge organizes your path from trusted repository to running service.
        </h1>
        <p className="text-base leading-relaxed text-ink-secondary sm:text-lg">
          DeployForge is a five-tier platform where authorized developers connect their own
          trusted GitHub repositories and deploy containerized applications locally or on AWS.
          Start today by creating your account and managing your projects.
        </p>

        <div className="flex flex-wrap items-center gap-3 pt-2">
          {user ? (
            <Link
              to="/workspace"
              className="inline-flex items-center justify-center rounded-token bg-accent px-5 py-2.5 text-sm font-medium text-white shadow-sm hover:bg-accent-hover"
            >
              Open workspace
            </Link>
          ) : (
            <>
              <Link
                to="/signup"
                className="inline-flex items-center justify-center rounded-token bg-accent px-5 py-2.5 text-sm font-medium text-white shadow-sm hover:bg-accent-hover"
              >
                Create account
              </Link>
              <Link
                to="/login"
                className="inline-flex items-center justify-center rounded-token border border-border bg-surface px-5 py-2.5 text-sm font-medium text-ink hover:bg-surface-muted"
              >
                Sign in
              </Link>
            </>
          )}
        </div>
      </section>

      <section aria-labelledby="tiers-heading" className="mt-12 space-y-4">
        <div>
          <h2 id="tiers-heading" className="text-lg font-semibold text-ink">
            Platform architecture roadmap
          </h2>
          <p className="text-sm text-ink-muted">
            Brick 1 delivers real developer accounts, revocable sessions, and project management.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {PLATFORM_TIERS.map((item) => (
            <Card key={item.title} className="p-5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-xs font-medium text-ink-muted">
                  {item.tier}
                </span>
                {item.status === 'available' ? (
                  <Badge tone="success">Live</Badge>
                ) : (
                  <Badge tone="neutral">Upcoming</Badge>
                )}
              </div>
              <h3 className="mt-3 text-base font-semibold text-ink">{item.title}</h3>
              <p className="mt-1.5 text-sm leading-relaxed text-ink-secondary">
                {item.description}
              </p>
            </Card>
          ))}
        </div>
      </section>
    </div>
  );
}
