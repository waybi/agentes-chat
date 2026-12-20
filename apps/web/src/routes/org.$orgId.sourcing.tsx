import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { SourcingWorkbenchPage } from "@/pages/sourcing/SourcingWorkbenchPage";

/** Sourcing and supply chain: the workbench with supplier base, low-price sentinel and sourcing radar. */
export const Route = createFileRoute("/org/$orgId/sourcing")({
  component: () => (
    <Main>
      <SourcingWorkbenchPage />
    </Main>
  ),
});
