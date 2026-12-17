export type AwsDemoInstanceType = 't3.micro' | 't3.small' | 'c7i-flex.large';

export interface AwsInstanceOption {
  instanceType: AwsDemoInstanceType;
  vcpu: number;
  memoryGib: number;
  architecture: 'x86_64';
  burstable: boolean;
  hourlyUsd: number;
  summary: string;
  tradeoff: string;
  recommendedForDemo: boolean;
}

export const AWS_DEMO_INSTANCE_OPTIONS: readonly AwsInstanceOption[] = [
  {
    instanceType: 't3.micro',
    vcpu: 2,
    memoryGib: 1,
    architecture: 'x86_64',
    burstable: true,
    hourlyUsd: 0.0116,
    summary: 'Smallest low-cost single-node demo option (2 vCPU, 1 GiB RAM).',
    tradeoff: 'Lowest cost (~$0.0116/hr), tight 1 GiB memory for multi-container workloads.',
    recommendedForDemo: true,
  },
  {
    instanceType: 't3.small',
    vcpu: 2,
    memoryGib: 2,
    architecture: 'x86_64',
    burstable: true,
    hourlyUsd: 0.0232,
    summary: 'Balanced demo option (2 vCPU, 2 GiB RAM) for Node/Nginx containers.',
    tradeoff: 'Double memory headroom vs t3.micro at ~$0.0232/hr.',
    recommendedForDemo: false,
  },
  {
    instanceType: 'c7i-flex.large',
    vcpu: 2,
    memoryGib: 4,
    architecture: 'x86_64',
    burstable: false,
    hourlyUsd: 0.085,
    summary: 'Higher-memory compute option matching the legacy sample default (2 vCPU, 4 GiB RAM).',
    tradeoff: 'Best CPU/RAM headroom but ~7.3x higher hourly cost (~$0.0850/hr).',
    recommendedForDemo: false,
  },
] as const;

export const AWS_DEMO_ALLOWED_INSTANCE_TYPES = [
  't3.micro',
  't3.small',
  'c7i-flex.large',
] as const;

export const AWS_MUMBAI_PRICING_METADATA = {
  region: 'ap-south-1',
  currency: 'USD',
  retrievedDate: '2026-12-16',
  source: 'AWS On-Demand published Mumbai (ap-south-1) baseline meters & calculator.aws',
  calculatorUrl: 'https://calculator.aws/',
  publicIpv4HourlyUsd: 0.005,
  ebsGp3GbMonthUsd: 0.0912,
  s3StandardGbMonthUsd: 0.025,
  s3EstimatedMonthlyRequestUsd: 0.01,
  ecrPrivateGbMonthUsd: 0.1,
  egressPerGbBeyondFreeUsd: 0.109,
  exclusions: [
    'Applicable regional taxes (such as 18% GST) are excluded.',
    'Free Tier or promotional credits are NOT assumed automatically; verify your active billing account.',
    'Variable outbound internet data transfer and CloudWatch custom log ingestion beyond baseline SSM depend on live usage.',
    'NAT Gateways, Application Load Balancers, Elastic IPs, RDS databases, customer-managed KMS keys, and Route 53 hosted zones are avoided.',
  ],
} as const;

export interface InfraCostLineItemDto {
  id: string;
  label: string;
  unitRateLabel: string;
  formula: string;
  amountUsd: number | null;
  status: 'KNOWN' | 'UNKNOWN_REQUIRES_ACK' | 'ZERO_BY_DESIGN';
  continuesWhenStopped: boolean;
  continuesAfterDestroy: boolean;
  notes: string;
}

export interface InfraCostScenarioDto {
  id: 'SHORT_DEMO' | 'MONTHLY_730H';
  label: string;
  assumedHours: number;
  storageRetentionDays: number;
  knownTotalUsd: number;
  hasUnknownRates: boolean;
  items: InfraCostLineItemDto[];
}

export interface InfraCostEstimateDto {
  region: string;
  currency: 'USD';
  retrievedDate: string;
  source: string;
  calculatorUrl: string;
  instanceType: AwsDemoInstanceType;
  rootVolumeSizeGb: number;
  assignPublicIp: boolean;
  enableEcr: boolean;
  hasUnknownRates: boolean;
  requiresExplicitAcknowledgement: boolean;
  exclusions: string[];
  scenarios: {
    shortDemo: InfraCostScenarioDto;
    monthly730h: InfraCostScenarioDto;
  };
  lifecycleImpact: {
    whileStoppedMonthlyUsd: number;
    whileStoppedNotes: string;
    afterDestroyMonthlyEstimateNote: string;
  };
}

function roundUsd(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function calculateAwsDemoCostEstimate(input: {
  instanceType: AwsDemoInstanceType;
  rootVolumeSizeGb: number;
  assignPublicIp: boolean;
  enableEcr: boolean;
  demoHours?: number;
}): InfraCostEstimateDto {
  const option =
    AWS_DEMO_INSTANCE_OPTIONS.find((item) => item.instanceType === input.instanceType) ??
    AWS_DEMO_INSTANCE_OPTIONS[0];
  const demoHours = Math.max(1, Math.min(24, Math.round(input.demoHours ?? 4)));
  const rootGb = Math.max(30, Math.min(80, Math.round(input.rootVolumeSizeGb)));

  const buildScenario = (
    id: 'SHORT_DEMO' | 'MONTHLY_730H',
    label: string,
    hours: number,
    retentionDays: number,
  ): InfraCostScenarioDto => {
    const retentionFraction = retentionDays / 30;
    const ec2Usd = roundUsd(option.hourlyUsd * hours);
    const ipv4Usd = input.assignPublicIp
      ? roundUsd(AWS_MUMBAI_PRICING_METADATA.publicIpv4HourlyUsd * hours)
      : 0;
    const ebsUsd = roundUsd(
      AWS_MUMBAI_PRICING_METADATA.ebsGp3GbMonthUsd * rootGb * retentionFraction,
    );
    const s3Usd = roundUsd(
      (AWS_MUMBAI_PRICING_METADATA.s3StandardGbMonthUsd * 0.01 +
        AWS_MUMBAI_PRICING_METADATA.s3EstimatedMonthlyRequestUsd) *
        retentionFraction,
    );
    const ecrUsd = input.enableEcr
      ? roundUsd(AWS_MUMBAI_PRICING_METADATA.ecrPrivateGbMonthUsd * 1 * retentionFraction)
      : 0;

    const items: InfraCostLineItemDto[] = [
      {
        id: 'ec2_compute',
        label: `EC2 ${option.instanceType} (${option.vcpu} vCPU, ${option.memoryGib} GiB)`,
        unitRateLabel: `$${option.hourlyUsd.toFixed(4)} / hr`,
        formula: `${hours}h × $${option.hourlyUsd.toFixed(4)}`,
        amountUsd: ec2Usd,
        status: 'KNOWN',
        continuesWhenStopped: false,
        continuesAfterDestroy: false,
        notes: 'On-Demand Linux rate in ap-south-1 while running.',
      },
      {
        id: 'public_ipv4',
        label: 'Public IPv4 address (for outbound SSM)',
        unitRateLabel: input.assignPublicIp ? '$0.0050 / hr' : 'Disabled',
        formula: input.assignPublicIp ? `${hours}h × $0.0050` : 'No public IPv4 attached',
        amountUsd: ipv4Usd,
        status: input.assignPublicIp ? 'KNOWN' : 'ZERO_BY_DESIGN',
        continuesWhenStopped: false,
        continuesAfterDestroy: false,
        notes: input.assignPublicIp
          ? 'Dynamic auto-assigned instance public IPv4 billed only while attached/running (no Elastic IP).'
          : 'No public IPv4 requested; outbound SSM without NAT requires VPC interface endpoints (~$7+/mo each) outside demo scope.',
      },
      {
        id: 'ebs_gp3',
        label: `Encrypted gp3 EBS root volume (${rootGb} GiB)`,
        unitRateLabel: `$${AWS_MUMBAI_PRICING_METADATA.ebsGp3GbMonthUsd.toFixed(4)} / GB-mo`,
        formula: `${rootGb} GiB × $${AWS_MUMBAI_PRICING_METADATA.ebsGp3GbMonthUsd.toFixed(4)} × (${retentionDays}/30d)`,
        amountUsd: ebsUsd,
        status: 'KNOWN',
        continuesWhenStopped: true,
        continuesAfterDestroy: false,
        notes: 'Billed continuously while EBS exists, including when EC2 is stopped, until terminated/destroyed.',
      },
      {
        id: 's3_backend',
        label: 'S3 remote state + .tflock requests (~10 MB)',
        unitRateLabel: '$0.025 / GB-mo + PUT/GET requests',
        formula: `~$0.01/mo baseline × (${retentionDays}/30d)`,
        amountUsd: s3Usd,
        status: 'KNOWN',
        continuesWhenStopped: true,
        continuesAfterDestroy: true,
        notes: 'Existing shared Terraform state bucket remains when an environment is destroyed.',
      },
      {
        id: 'ecr_storage',
        label: input.enableEcr ? 'Private ECR repository (~1 GiB assumed)' : 'Private ECR repository',
        unitRateLabel: input.enableEcr ? '$0.10 / GB-mo' : 'Disabled',
        formula: input.enableEcr ? `1 GiB × $0.10 × (${retentionDays}/30d)` : 'Not provisioned',
        amountUsd: ecrUsd,
        status: input.enableEcr ? 'KNOWN' : 'ZERO_BY_DESIGN',
        continuesWhenStopped: true,
        continuesAfterDestroy: false,
        notes: 'Persists while repository/images remain; empty ECR repo removed on destroy.',
      },
      {
        id: 'ssm_agent',
        label: 'AWS Systems Manager (Standard fleet management)',
        unitRateLabel: '$0.00 (Standard tier)',
        formula: 'Standard EC2 instance tier',
        amountUsd: 0,
        status: 'ZERO_BY_DESIGN',
        continuesWhenStopped: false,
        continuesAfterDestroy: false,
        notes: 'Standard managed node tier; detailed EC2 monitoring and CloudWatch Logs remain off unless explicitly opted in.',
      },
      {
        id: 'cloudwatch_observability',
        label: 'Optional CloudWatch host metrics & lifecycle log group',
        unitRateLabel: 'Standard GetMetricData / Log ingestion & retention (when opted in)',
        formula: 'Disabled by default ($0.00); variable per-GB ingestion & API requests when enabled',
        amountUsd: null,
        status: 'UNKNOWN_REQUIRES_ACK',
        continuesWhenStopped: true,
        continuesAfterDestroy: false,
        notes: 'Disabled by default. When enabled via Terraform + opt-in toggles, retained CloudWatch Log storage persists until expired or deleted by destroy.',
      },
      {
        id: 'data_egress',
        label: 'Internet data transfer out & custom log ingestion',
        unitRateLabel: '~$0.109 / GB beyond plan tier',
        formula: 'Variable outbound traffic (usage unknown at plan time)',
        amountUsd: null,
        status: 'UNKNOWN_REQUIRES_ACK',
        continuesWhenStopped: false,
        continuesAfterDestroy: false,
        notes: 'Actual outbound package download / container pull bytes vary; never assumed $0.00.',
      },
    ];

    const knownTotalUsd = roundUsd(
      items.reduce((acc, item) => acc + (item.amountUsd ?? 0), 0),
    );

    return {
      id,
      label,
      assumedHours: hours,
      storageRetentionDays: retentionDays,
      knownTotalUsd,
      hasUnknownRates: true,
      items,
    };
  };

  const whileStoppedMonthlyUsd = roundUsd(
    AWS_MUMBAI_PRICING_METADATA.ebsGp3GbMonthUsd * rootGb +
      AWS_MUMBAI_PRICING_METADATA.s3StandardGbMonthUsd * 0.01 +
      AWS_MUMBAI_PRICING_METADATA.s3EstimatedMonthlyRequestUsd +
      (input.enableEcr ? AWS_MUMBAI_PRICING_METADATA.ecrPrivateGbMonthUsd : 0),
  );

  return {
    region: AWS_MUMBAI_PRICING_METADATA.region,
    currency: AWS_MUMBAI_PRICING_METADATA.currency,
    retrievedDate: AWS_MUMBAI_PRICING_METADATA.retrievedDate,
    source: AWS_MUMBAI_PRICING_METADATA.source,
    calculatorUrl: AWS_MUMBAI_PRICING_METADATA.calculatorUrl,
    instanceType: option.instanceType,
    rootVolumeSizeGb: rootGb,
    assignPublicIp: input.assignPublicIp,
    enableEcr: input.enableEcr,
    hasUnknownRates: true,
    requiresExplicitAcknowledgement: true,
    exclusions: [...AWS_MUMBAI_PRICING_METADATA.exclusions],
    scenarios: {
      shortDemo: buildScenario(
        'SHORT_DEMO',
        `Short demo (${demoHours}h active, 1d retention)`,
        demoHours,
        1,
      ),
      monthly730h: buildScenario(
        'MONTHLY_730H',
        'Continuous 730-hour month (ap-south-1)',
        730,
        30,
      ),
    },
    lifecycleImpact: {
      whileStoppedMonthlyUsd,
      whileStoppedNotes:
        'Stopping EC2 pauses hourly compute (and unassociated dynamic IPv4), while EBS gp3, S3 state, and ECR image storage continue billing until destroyed.',
      afterDestroyMonthlyEstimateNote:
        'After executing an approved Destroy plan, EC2/VPC/EBS/ECR charges end (verify no orphaned snapshots or non-empty ECR images remain). Only the shared Terraform S3 state bucket (~$0.01–$0.03/mo for small state history) persists independently.',
    },
  };
}
