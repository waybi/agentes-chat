import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { AttentionNote, Chip, ChipButton, CountBadge, CountChip } from "../src/components/Chip";

const meta = {
  title: "Kit/Status/Chip",
  component: Chip,
  subcomponents: { ChipButton, CountChip, CountBadge, AttentionNote },
  parameters: { layout: "centered" },
  args: { children: "Draft" },
} satisfies Meta<typeof Chip>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Neutral: Story = {};
export const Tones: Story = {
  render: () => (
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
      <Chip tone="neutral">Draft</Chip>
      <Chip tone="waiting" icon="waiting">
        Waiting for Walter
      </Chip>
      <Chip tone="done" icon="check">
        Done
      </Chip>
      <Chip tone="info">New</Chip>
      <Chip tone="saving">Saving</Chip>
    </div>
  ),
};
export const SystemTones: Story = {
  name: "System tones, compact",
  render: () => (
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
      <Chip size="sm" tone="accent">
        Yours
      </Chip>
      <Chip size="sm" tone="purple">
        Working
      </Chip>
      <Chip size="sm" tone="green">
        In progress
      </Chip>
      <Chip size="sm" tone="orange">
        Waiting
      </Chip>
      <Chip size="sm" tone="quiet">
        Closed
      </Chip>
      <ChipButton size="sm" tone="orange" outline onClick={fn()}>
        Resolve
      </ChipButton>
    </div>
  ),
};
export const AsButton: Story = {
  name: "As button",
  render: () => (
    <ChipButton icon="members" onClick={fn()}>
      Everyone
    </ChipButton>
  ),
};
export const Counts: Story = {
  render: () => (
    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
      <CountChip>4</CountChip>
      <CountChip strong>12</CountChip>
      <CountChip size="sm">3</CountChip>
      <CountBadge>9</CountBadge>
      <CountBadge>99+</CountBadge>
    </div>
  ),
};
export const Attention: Story = { render: () => <AttentionNote>Needs approval</AttentionNote> };
export const LongText: Story = {
  name: "Long text",
  render: () => (
    <div style={{ width: 160 }}>
      <Chip tone="waiting">Waiting for João Pedro Albuquerque de Oliveira</Chip>
    </div>
  ),
};
