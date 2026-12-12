'use client';

import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { ReactNode } from 'react';

interface ConfigSettingItemProps {
    /** Unique identifier for accessibility */
    id: string;
    /** Main label text */
    label: string;
    /** Optional description text shown below label */
    description?: string;
    /** The control element (Input, Switch, Select, etc.) */
    children: ReactNode;
    /** Optional full-width helper content shown below the setting row */
    footer?: ReactNode;
    /** Additional classes for the container */
    className?: string;
    /** Whether to center items vertically (default) or align to start */
    alignStart?: boolean;
}

/**
 * A standardized setting item with consistent styling.
 * Provides bordered container with label + description on the left and control on the right.
 *
 * Border hierarchy: This component owns the border for individual settings.
 * Parent should NOT add additional borders around this component.
 */
export function ConfigSettingItem({
    id,
    label,
    description,
    children,
    footer,
    className,
    alignStart = false,
}: ConfigSettingItemProps) {
    return (
        <div className={cn('p-3 md:p-4 border rounded-lg', className)}>
            <div
                className={cn(
                    'flex flex-row justify-between gap-3',
                    alignStart ? 'items-start' : 'items-center',
                )}
            >
                <div className="space-y-1 flex-1">
                    <Label htmlFor={id} className="text-sm font-medium cursor-pointer">
                        {label}
                    </Label>
                    {description && <p className="text-xs text-muted-foreground">{description}</p>}
                </div>
                <div className="shrink-0">{children}</div>
            </div>
            {footer && <div className="mt-2.5 border-t border-border/60 pt-2.5">{footer}</div>}
        </div>
    );
}
