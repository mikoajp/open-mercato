import * as React from 'react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'

export type OrganizationRequiredNoticeProps = {
  title: string
  description: string
  testId: string
}

/**
 * Information alert for a ledger action that belongs to one organization,
 * shown instead of it under "All organizations" (same alert as the trial
 * balance's `organization_required` state).
 */
export function OrganizationRequiredNotice({ title, description, testId }: OrganizationRequiredNoticeProps) {
  return (
    <Alert status="information" data-testid={testId}>
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{description}</AlertDescription>
    </Alert>
  )
}
