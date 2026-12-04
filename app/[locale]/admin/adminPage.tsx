'use client';

import {
    Activity,
    BookOpen,
    CalendarClock,
    ChevronRight,
    Cog,
    Database,
    FileText,
    Gamepad2Icon,
    History,
    KeyRound,
    Mail,
    MessagesSquare,
    MonitorX,
    RefreshCw,
    Shield,
    SquarePlay,
    TableOfContents,
    Ticket,
    Undo2,
    UsersIcon,
} from 'lucide-react';
import { Link } from '@/i18n/navigation';

type AdminItem = {
    name: string;
    description: string;
    link: string;
    Icon: typeof UsersIcon;
};

type AdminSection = {
    title: string;
    items: AdminItem[];
};

const sections: AdminSection[] = [
    {
        title: 'Core',
        items: [
            {
                name: 'Users',
                description: 'Manage accounts & roles',
                link: '/admin/users',
                Icon: UsersIcon,
            },
            {
                name: 'Gameservers',
                description: 'View & edit servers',
                link: '/admin/gameservers',
                Icon: Gamepad2Icon,
            },
            {
                name: 'Wings',
                description: 'Node management',
                link: '/admin/wings',
                Icon: SquarePlay,
            },
            {
                name: 'Tickets (legacy)',
                description: 'Old contact form requests',
                link: '/admin/tickets',
                Icon: Ticket,
            },
            {
                name: 'Support Inbox',
                description: 'New ticket system: reply, notes, assign',
                link: '/admin/support',
                Icon: MessagesSquare,
            },
        ],
    },
    {
        title: 'Billing',
        items: [
            {
                name: 'Stripe Sessions',
                description: 'Checkout & payment sessions',
                link: '/admin/sessions',
                Icon: CalendarClock,
            },
            {
                name: 'Refunds',
                description: 'Process & review refunds',
                link: '/admin/refunds',
                Icon: Undo2,
            },
        ],
    },
    {
        title: 'Developer',
        items: [
            {
                name: 'API Keys',
                description: 'Create & revoke project API keys',
                link: '/admin/api-keys',
                Icon: KeyRound,
            },
        ],
    },
    {
        title: 'System',
        items: [
            {
                name: 'System Status',
                description: 'Health & uptime',
                link: '/admin/status',
                Icon: Activity,
            },
            {
                name: 'Logs',
                description: 'Application & worker logs',
                link: '/admin/logs',
                Icon: FileText,
            },
            {
                name: 'Emails',
                description: 'Sent mail, failures & retries',
                link: '/admin/emails',
                Icon: Mail,
            },
            {
                name: 'Job Status',
                description: 'Background job monitoring',
                link: '/admin/jobStatus',
                Icon: MonitorX,
            },
            {
                name: 'Cache Invalidation',
                description: 'Clear cached data',
                link: '/admin/cache-invalidation',
                Icon: RefreshCw,
            },
            {
                name: 'Key-Value Store',
                description: 'Runtime configuration',
                link: '/admin/keyvalue',
                Icon: Database,
            },
            {
                name: 'Provision By Id',
                description: 'Manual server provisioning',
                link: '/admin/TestInternalFunctions/provisionById',
                Icon: Cog,
            },
        ],
    },
    {
        title: 'Content',
        items: [
            {
                name: 'Blog',
                description: 'Create & manage posts',
                link: '/admin/blog',
                Icon: BookOpen,
            },
            {
                name: 'Neuigkeiten',
                description: 'Changelog & updates',
                link: '/admin/changelog',
                Icon: History,
            },
            {
                name: 'FAQ',
                description: 'Frequently asked questions',
                link: '/admin/faq',
                Icon: TableOfContents,
            },
        ],
    },
];

const appVersion = process.env.NEXT_PUBLIC_APP_VERSION || 'unknown';
const deploymentEnv = process.env.NEXT_PUBLIC_DEPLOYMENT_ENV;
const instanceId = process.env.NEXT_PUBLIC_INSTANCE_ID;

interface AdminPageProps {
    BUILD_DATE?: string;
    GIT_COMMIT?: string;
    GIT_COMMIT_TIME?: string;
}

// Gitea mirror of this repo; commit hashes link to <base>/commit/<hash>.
const GIT_REPO_URL = 'https://tea.scyed.de/jackinatox/lake';

// Fixed time zone so server and client render the same string (no hydration mismatch).
const dateTimeFormat = new Intl.DateTimeFormat('de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Berlin',
});

function formatDateTime(value?: string) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return `${dateTimeFormat.format(date)} Uhr`;
}

export default function AdminPage({ BUILD_DATE, GIT_COMMIT, GIT_COMMIT_TIME }: AdminPageProps) {
    const buildInfo: { label: string; value?: string; href?: string }[] = [
        { label: 'Version', value: appVersion },
        { label: 'Env', value: deploymentEnv },
        { label: 'Instance', value: instanceId },
        { label: 'Build', value: formatDateTime(BUILD_DATE) },
        {
            label: 'Commit',
            value: GIT_COMMIT ?? '—',
            href: GIT_COMMIT ? `${GIT_REPO_URL}/commit/${GIT_COMMIT}` : undefined,
        },
        { label: 'Commit vom', value: formatDateTime(GIT_COMMIT_TIME) },
    ].filter((entry) => entry.value);

    return (
        <div className="w-full py-4 sm:mx-auto sm:px-4 md:py-8 lg:max-w-5xl xl:max-w-6xl">
            {/* Header */}
            <div className="mb-6 flex items-center gap-3 md:mb-8">
                <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10 md:h-12 md:w-12">
                    <Shield className="h-5 w-5 text-primary md:h-6 md:w-6" />
                </div>
                <div>
                    <h1 className="text-xl font-semibold text-foreground md:text-2xl">Admin</h1>
                    <p className="text-xs text-muted-foreground md:text-sm">
                        Lake management console
                    </p>
                </div>
            </div>

            {/* Sections */}
            <div className="space-y-6">
                {sections.map((section) => (
                    <div key={section.title}>
                        <h2 className="mb-2 px-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                            {section.title}
                        </h2>
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                            {section.items.map((item) => (
                                <Link
                                    key={item.name}
                                    href={item.link}
                                    className="flex items-center gap-3 rounded-xl border border-border bg-card px-3 py-3 transition-colors hover:bg-accent/60 active:bg-accent sm:px-4 sm:py-3.5"
                                >
                                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted/80 sm:h-10 sm:w-10">
                                        <item.Icon className="h-4.5 w-4.5 text-foreground/70 sm:h-5 sm:w-5" />
                                    </div>
                                    <div className="min-w-0 flex-1">
                                        <div className="text-sm font-medium text-foreground">
                                            {item.name}
                                        </div>
                                        <div className="truncate text-xs text-muted-foreground">
                                            {item.description}
                                        </div>
                                    </div>
                                    <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/50" />
                                </Link>
                            ))}
                        </div>
                    </div>
                ))}
            </div>

            {/* Footer */}
            <footer className="mt-8 border-t border-border/60 pt-4">
                <dl className="flex flex-wrap justify-center gap-x-5 gap-y-1.5 text-[11px] text-muted-foreground/60">
                    {buildInfo.map(({ label, value, href }) => (
                        <div key={label} className="flex items-center gap-1.5">
                            <dt className="uppercase tracking-wider">{label}</dt>
                            <dd className="font-mono text-foreground/70">
                                {href ? (
                                    <a
                                        href={href}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="underline decoration-dotted underline-offset-2 transition-colors hover:text-foreground"
                                    >
                                        {value}
                                    </a>
                                ) : (
                                    value
                                )}
                            </dd>
                        </div>
                    ))}
                </dl>
            </footer>
        </div>
    );
}
