/**
 * Policy-related types (sandbox and approval policies)
 */

import { ID, Timestamps, ApprovalStatus, RiskLevel, PolicyDecision, ActionType } from './common';

export interface SandboxPolicy extends Timestamps {
  id: ID;
  name: string;
  description: string;
  enabled: boolean;
  priority: number; // Higher = evaluated first
  
  // Restrictions
  allow_filesystem_write: boolean;
  allowed_paths: string[];
  blocked_paths: string[];
  
  allow_network: boolean;
  allowed_domains: string[];
  blocked_domains: string[];
  
  allow_shell_commands: boolean;
  allowed_commands: string[];
  blocked_commands: string[];
  
  allow_env_vars: boolean;
  allowed_env_vars: string[];
  blocked_env_vars: string[];
  
  // Limits
  max_file_size_bytes: number | null;
  max_execution_time_ms: number | null;
  max_token_usage: number | null;
  
  metadata: Record<string, unknown>;
}

export interface ApprovalPolicy extends Timestamps {
  id: ID;
  version: number;
  name: string;
  description: string;
  enabled: boolean;
  priority: number; // Higher = evaluated first
  action_type?: ActionType | null;
  decision?: PolicyDecision;
  match_pattern?: string | null;
  protected_paths?: string[];
  allowed_tools?: string[];
  blocked_tools?: string[];
  require_reason?: boolean;
  
  // Conditions
  risk_levels: RiskLevel[];
  tool_patterns: string[]; // Glob patterns
  file_patterns: string[]; // Glob patterns
  
  // Action
  requires_approval: boolean;
  auto_approve: boolean;
  
  // Timeout
  approval_timeout_ms: number | null;
  
  metadata: Record<string, unknown>;
}

export interface Approval extends Timestamps {
  id: ID;
  task_id: ID;
  execution_event_id: ID | null;
  status: ApprovalStatus;
  risk_level: RiskLevel;
  action_type?: ActionType | null;
  title?: string | null;
  description?: string | null;
  command?: string | null;
  tool_name?: string | null;
  target_path?: string | null;
  policy_id?: ID | null;
  
  // Request details
  request_type: ApprovalRequestType;
  request_message: string;
  request_data: Record<string, unknown>;
  
  // Response
  approved_by: string | null;
  approved_at: string | null;
  denied_at: string | null;
  denial_reason: string | null;
  decided_at?: string | null;
  decided_by?: string | null;
  decision_reason?: string | null;
  requested_by?: string | null;
  expires_at: string | null;
  
  metadata: Record<string, unknown>;
}

export interface ExecutionPolicy extends Timestamps {
  id: ID;
  version: number;
  name: string;
  description: string;
  enabled: boolean;
  priority: number;
  action_type: ActionType;
  risk_level: RiskLevel;
  risk_levels: RiskLevel[];
  decision: PolicyDecision;
  match_pattern: string | null;
  protected_paths: string[];
  allowed_tools: string[];
  blocked_tools: string[];
  require_reason: boolean;
  metadata: Record<string, unknown>;
}

export interface ApprovalRequest extends Timestamps {
  id: ID;
  task_id: ID;
  execution_event_id: ID | null;
  action_type: ActionType | null;
  title: string | null;
  description: string | null;
  command: string | null;
  tool_name: string | null;
  target_path: string | null;
  risk_level: RiskLevel;
  status: ApprovalStatus;
  requested_by: string | null;
  requested_at: string;
  decided_at: string | null;
  decided_by: string | null;
  decision_reason: string | null;
  expires_at: string | null;
  policy_id: ID | null;
  request_type: ApprovalRequestType;
  request_message: string;
  request_data: Record<string, unknown>;
  approved_by: string | null;
  approved_at: string | null;
  denied_at: string | null;
  denial_reason: string | null;
  metadata: Record<string, unknown>;
  /** Worker-execution details (goal, proposal, runtime, directory) when the task belongs to an autonomous loop run. */
  context?: ApprovalContext | null;
}

export interface ApprovalContext {
  kind: 'loop_worker';
  goal_objective: string | null;
  proposal_title: string | null;
  loop_run_id: string;
  lease_role: string | null;
  runtime: string | null;
  working_directory: string | null;
  prompt_preview: string | null;
  research?: {
    review_status: string;
    replies: number;
    accepted_checks: number;
    adverse_checks: number;
    review_scope: 'proposal' | 'parent';
    goal_token_limit: number | null;
    checker_runtime: string | null;
  };
}

export interface RiskAssessment {
  action_type: ActionType;
  risk_level: RiskLevel;
  matched_rules: string[];
  explanation: string;
  recommended_decision: PolicyDecision;
  metadata: Record<string, unknown>;
}

export enum ApprovalRequestType {
  TOOL_CALL = 'tool_call',
  FILE_WRITE = 'file_write',
  SHELL_COMMAND = 'shell_command',
  NETWORK_REQUEST = 'network_request',
  HIGH_RISK_ACTION = 'high_risk_action',
}

export interface SandboxPolicyCreateInput {
  name: string;
  description: string;
  enabled?: boolean;
  priority?: number;
  allow_filesystem_write?: boolean;
  allowed_paths?: string[];
  blocked_paths?: string[];
  allow_network?: boolean;
  allowed_domains?: string[];
  blocked_domains?: string[];
  allow_shell_commands?: boolean;
  allowed_commands?: string[];
  blocked_commands?: string[];
  allow_env_vars?: boolean;
  allowed_env_vars?: string[];
  blocked_env_vars?: string[];
  max_file_size_bytes?: number;
  max_execution_time_ms?: number;
  max_token_usage?: number;
  metadata?: Record<string, unknown>;
}

export interface ApprovalPolicyCreateInput {
  name: string;
  description: string;
  enabled?: boolean;
  priority?: number;
  action_type?: ActionType;
  decision?: PolicyDecision;
  match_pattern?: string;
  protected_paths?: string[];
  allowed_tools?: string[];
  blocked_tools?: string[];
  require_reason?: boolean;
  risk_levels?: RiskLevel[];
  tool_patterns?: string[];
  file_patterns?: string[];
  requires_approval?: boolean;
  auto_approve?: boolean;
  approval_timeout_ms?: number;
  metadata?: Record<string, unknown>;
}

export interface ApprovalDecision {
  approval_id: ID;
  approved: boolean;
  reason?: string;
}
