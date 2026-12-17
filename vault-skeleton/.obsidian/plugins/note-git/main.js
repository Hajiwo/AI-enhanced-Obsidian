'use strict';

const obsidian = require('obsidian');
const { Plugin, Modal, MarkdownView, Notice } = obsidian;
const { execFile } = require('child_process');

const TOOL_PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];

function runGit(cwd, args) {
	return new Promise((resolve) => {
		const env = Object.assign({}, process.env, {
			PATH: TOOL_PATH.concat(process.env.PATH || '').join(':'),
		});
		execFile('git', args, { cwd, timeout: 15000, maxBuffer: 8 * 1024 * 1024, env }, (err, stdout, stderr) => {
			resolve({
				ok: !err,
				out: String(stdout || ''),
				err: String(stderr || (err && err.message) || '').trim(),
			});
		});
	});
}

class CommitPreviewModal extends Modal {
	constructor(app, title, text) {
		super(app);
		this.modalTitle = title;
		this.previewText = text;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h3', { text: this.modalTitle });
		const pre = contentEl.createEl('pre', { cls: 'note-git-preview-pre' });
		pre.setText(this.previewText || '(empty)');
	}

	onClose() {
		this.contentEl.empty();
	}
}

class NoteGitModal extends Modal {
	constructor(app, plugin, file) {
		super(app);
		this.plugin = plugin;
		this.file = file;
		this.diffVisible = false;
	}

	get cwd() {
		return this.app.vault.adapter.basePath;
	}

	async onOpen() {
		this.modalEl.addClass('note-git-modal');
		await this.render();
	}

	onClose() {
		this.contentEl.empty();
	}

	async getFileStatus() {
		const rel = this.file.path;
		const ignored = await runGit(this.cwd, ['check-ignore', '-q', rel]);
		if (ignored.ok) return 'ignored';

		const st = await runGit(this.cwd, ['status', '--porcelain', '--', rel]);
		const line = st.out.trim();
		if (!line) return 'clean';
		if (line.startsWith('??')) return 'untracked';
		return 'modified';
	}

	async render() {
		const { contentEl } = this;
		contentEl.empty();

		const rel = this.file.path;
		const status = await this.getFileStatus();

		// Header
		const header = contentEl.createDiv({ cls: 'note-git-header' });
		header.createEl('h3', { text: this.file.basename, cls: 'note-git-title' });
		const badgeLabels = {
			clean: 'Clean',
			modified: 'Modified',
			untracked: 'Untracked',
			ignored: 'Ignored by .gitignore',
		};
		header.createSpan({
			text: badgeLabels[status] || status,
			cls: `note-git-badge is-${status}`,
		});

		// Commit row for this note
		if (status !== 'ignored') {
			const commitRow = contentEl.createDiv({ cls: 'note-git-commit-row' });
			const input = commitRow.createEl('input', {
				type: 'text',
				placeholder: `Update ${this.file.basename}`,
			});
			const commitBtn = commitRow.createEl('button', {
				text: 'Save Snapshot',
				cls: 'mod-cta',
			});
			if (status === 'clean') {
				commitBtn.disabled = true;
				commitBtn.setText('Up to date');
			}
			commitBtn.addEventListener('click', async () => {
				const msg = input.value.trim() || `Update ${this.file.basename}`;
				commitBtn.disabled = true;
				const addRes = await runGit(this.cwd, ['add', '--', rel]);
				if (!addRes.ok) {
					new Notice(`Git add failed: ${addRes.err}`);
					commitBtn.disabled = false;
					return;
				}
				const cRes = await runGit(this.cwd, ['commit', '-m', msg, '--', rel]);
				if (!cRes.ok) {
					new Notice(`Git commit failed: ${cRes.err || cRes.out}`);
					commitBtn.disabled = false;
					return;
				}
				new Notice(`Saved snapshot: ${msg}`);
				await this.render();
			});

			// Quick actions row
			const actionsRow = contentEl.createDiv({ cls: 'note-git-actions-row' });
			if (status === 'modified') {
				const diffBtn = actionsRow.createEl('button', {
					text: this.diffVisible ? 'Hide Diff' : 'Show Diff',
				});
				diffBtn.addEventListener('click', async () => {
					this.diffVisible = !this.diffVisible;
					await this.render();
				});

				const discardBtn = actionsRow.createEl('button', {
					text: 'Discard Changes',
					cls: 'mod-warning',
				});
				let armed = false;
				discardBtn.addEventListener('click', async () => {
					if (!armed) {
						armed = true;
						discardBtn.setText('Click again to confirm discard');
						setTimeout(() => {
							armed = false;
							discardBtn.setText('Discard Changes');
						}, 4000);
						return;
					}
					const res = await runGit(this.cwd, ['checkout', '--', rel]);
					if (res.ok) {
						new Notice(`Discarded changes in ${this.file.basename}`);
						this.diffVisible = false;
						await this.render();
					} else {
						new Notice(`Discard failed: ${res.err}`);
					}
				});
			}

			// Diff box
			if (this.diffVisible && status === 'modified') {
				const diffRes = await runGit(this.cwd, ['diff', 'HEAD', '--', rel]);
				const diffBox = contentEl.createDiv({ cls: 'note-git-diff' });
				const lines = (diffRes.out || '(no diff)').split('\n');
				for (const line of lines) {
					if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
						continue;
					}
					const span = diffBox.createSpan({ text: line });
					if (line.startsWith('+')) span.addClass('note-git-diff-add');
					else if (line.startsWith('-')) span.addClass('note-git-diff-del');
					else if (line.startsWith('@@')) span.addClass('note-git-diff-hunk');
					else span.style.display = 'block';
				}
			}
		}

		// History
		contentEl.createDiv({ text: 'History (this note)', cls: 'note-git-history-title' });
		const logRes = await runGit(this.cwd, [
			'log',
			'-n',
			'20',
			'--pretty=format:%H\t%h\t%ad\t%s',
			'--date=short',
			'--',
			rel,
		]);

		const list = contentEl.createDiv({ cls: 'note-git-history-list' });
		const entries = logRes.out.trim() ? logRes.out.trim().split('\n') : [];
		if (entries.length === 0) {
			list.createDiv({ text: 'No commits yet for this note.', cls: 'note-git-commit-sub' });
		} else {
			for (const entry of entries) {
				const [fullHash, shortHash, date, ...msgParts] = entry.split('\t');
				const msg = msgParts.join('\t');
				const row = list.createDiv({ cls: 'note-git-commit-item' });
				const meta = row.createDiv({ cls: 'note-git-commit-meta' });
				meta.createDiv({ text: msg || '(no message)', cls: 'note-git-commit-msg' });
				meta.createDiv({ text: `${date} · ${shortHash}`, cls: 'note-git-commit-sub' });

				const btns = row.createDiv({ cls: 'note-git-commit-btns' });
				const viewBtn = btns.createEl('button', { text: 'View' });
				viewBtn.addEventListener('click', async () => {
					const showRes = await runGit(this.cwd, ['show', `${fullHash}:${rel}`]);
					new CommitPreviewModal(this.app, `${this.file.basename} @ ${shortHash} (${date})`, showRes.out).open();
				});

				const restoreBtn = btns.createEl('button', { text: 'Restore' });
				let armedRestore = false;
				restoreBtn.addEventListener('click', async () => {
					if (!armedRestore) {
						armedRestore = true;
						restoreBtn.setText('Confirm?');
						restoreBtn.addClass('mod-warning');
						setTimeout(() => {
							armedRestore = false;
							restoreBtn.setText('Restore');
							restoreBtn.removeClass('mod-warning');
						}, 4000);
						return;
					}
					const res = await runGit(this.cwd, ['checkout', fullHash, '--', rel]);
					if (res.ok) {
						new Notice(`Restored ${this.file.basename} to ${shortHash}`);
						await this.render();
					} else {
						new Notice(`Restore failed: ${res.err}`);
					}
				});
			}
		}

		// Footer: Vault-wide status & commit all
		const vaultSt = await runGit(this.cwd, ['status', '--porcelain']);
		const changedCount = vaultSt.out.trim() ? vaultSt.out.trim().split('\n').length : 0;
		const footer = contentEl.createDiv({ cls: 'note-git-footer' });
		footer.createSpan({
			text: changedCount === 0 ? 'Vault: all notes committed' : `Vault: ${changedCount} file(s) changed`,
		});
		const commitAllBtn = footer.createEl('button', { text: 'Commit All Vault Changes' });
		commitAllBtn.disabled = changedCount === 0;
		commitAllBtn.addEventListener('click', async () => {
			commitAllBtn.disabled = true;
			const today = new Date().toLocaleDateString('sv');
			const addRes = await runGit(this.cwd, ['add', '-A']);
			if (!addRes.ok) {
				new Notice(`Git add failed: ${addRes.err}`);
				commitAllBtn.disabled = false;
				return;
			}
			const cRes = await runGit(this.cwd, ['commit', '-m', `Vault snapshot ${today}`]);
			if (!cRes.ok) {
				new Notice(`Commit failed: ${cRes.err || cRes.out}`);
				commitAllBtn.disabled = false;
				return;
			}
			new Notice(`Committed ${changedCount} file(s)`);
			await this.render();
		});
	}
}

module.exports = class NoteGitPlugin extends Plugin {
	async onload() {
		this._attachedViews = new WeakSet();

		this.addCommand({
			id: 'open-note-git',
			name: 'Open Note Git (history, diff & commit)',
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file) return false;
				if (!checking) new NoteGitModal(this.app, this, file).open();
				return true;
			},
		});

		this.addRibbonIcon('git-branch', 'Note Git (active note)', () => {
			const file = this.app.workspace.getActiveFile();
			if (!file) {
				new Notice('Open a note first.');
				return;
			}
			new NoteGitModal(this.app, this, file).open();
		});

		const attachAll = () => {
			this.app.workspace.iterateAllLeaves((leaf) => {
				const view = leaf.view;
				if (view instanceof MarkdownView && !this._attachedViews.has(view)) {
					this._attachedViews.add(view);
					view.addAction('git-branch', 'Note Git: diff, history & commit', () => {
						if (view.file) {
							new NoteGitModal(this.app, this, view.file).open();
						}
					});
				}
			});
		};

		this.app.workspace.onLayoutReady(attachAll);
		this.registerEvent(this.app.workspace.on('active-leaf-change', attachAll));
		this.registerEvent(this.app.workspace.on('layout-change', attachAll));
	}
};
