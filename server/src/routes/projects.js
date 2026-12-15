// Replaces Project/project_back.php and the proposal upload in Dashboard/dash_back.php
import { Router } from 'express';
import multer from 'multer';
import { one, query, withTransaction } from '../db.js';
import { saveProposalFile } from '../storage.js';
import { HttpError, isDate, text, toId, toMoney } from '../validate.js';

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

const TASK_STATUSES = ['Pending', 'In Progress', 'Completed'];
const PRIORITIES = ['Low', 'Medium', 'High'];

// ---------------------------------------------------------------------
// POST /api/projects/proposals  ("Send Project Proposal" on the dashboard)
// ---------------------------------------------------------------------
router.post('/proposals', upload.single('proposal_file'), async (req, res) => {
  const clientEmail = text(req.body.client_email);
  const address = text(req.body.location_address);
  const startDate = req.body.start_date;
  const endDate = req.body.end_date;
  const cost = toMoney(req.body.project_cost);

  if (!clientEmail || !address || !isDate(startDate) || !isDate(endDate) || cost === null) {
    throw new HttpError(400, 'Please fill in every field of the proposal.');
  }
  if (!req.file) throw new HttpError(400, 'Please attach the proposal file.');

  const proposalFilePath = await saveProposalFile(req.file);

  const project = await withTransaction(async (db) => {
    // 1) A client account with this email that already has a client record
    const { rows: found } = await db.query(
      `SELECT u."Account_ID", c."Client_ID"
       FROM useraccount u
       JOIN client c ON u."Account_ID" = c."Account_ID"
       WHERE lower(u."Email") = lower($1)
       ORDER BY c."Client_ID"
       LIMIT 1`,
      [clientEmail],
    );
    let clientId = found[0]?.Client_ID;

    if (!clientId) {
      // 2) A registered account with this email but no client record yet
      const { rows: users } = await db.query(
        `SELECT "Account_ID" FROM useraccount
         WHERE lower("Email") = lower($1)
         ORDER BY "Account_ID" LIMIT 1`,
        [clientEmail],
      );
      let clientAccountId = users[0]?.Account_ID;

      // 3) Nobody with that email: create a placeholder account using the email
      if (!clientAccountId) {
        const { rows: inserted } = await db.query(
          `INSERT INTO useraccount ("Email", "AccountStatus")
           VALUES ($1, 'Active') RETURNING "Account_ID"`,
          [clientEmail],
        );
        clientAccountId = inserted[0].Account_ID;
      }

      const { rows: newClient } = await db.query(
        `INSERT INTO client ("Account_ID", "CreatedBy_ID", "BudgetAllocation")
         VALUES ($1, $2, 0.00) RETURNING "Client_ID"`,
        [clientAccountId, req.accountId],
      );
      clientId = newClient[0].Client_ID;
    }

    const { rows } = await db.query(
      `INSERT INTO project ("Client_ID", "CreatedBy_ID", "LocationAddress", "StartDate", "EndDate",
                            "ProjectTotalCost", "ProjectProposalFile", "ProjectStatus")
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'Pending')
       RETURNING "Project_ID"`,
      [clientId, req.accountId, address, startDate, endDate, cost, proposalFilePath],
    );
    return rows[0];
  });

  res.status(201).json({ project });
});

// ---------------------------------------------------------------------
// Everything below is for one project: /api/projects/:id/...
// ---------------------------------------------------------------------
const projectRouter = Router({ mergeParams: true });
router.use('/:id', loadProject, projectRouter);

// Works out who you are on this project (client / creator / assigned designer)
async function loadProject(req, res, next) {
  const projectId = toId(req.params.id);
  if (!projectId) throw new HttpError(400, 'Invalid project ID.');

  const row = await one(
    `SELECT p."Project_ID", p."Client_ID", p."CreatedBy_ID", p."ProjectStatus",
            c."Account_ID" AS "ClientAccount_ID",
            EXISTS (SELECT 1 FROM projectassignment pa
                    WHERE pa."Project_ID" = p."Project_ID" AND pa."Account_ID" = $2) AS "isAssigned"
     FROM project p
     LEFT JOIN client c ON p."Client_ID" = c."Client_ID"
     WHERE p."Project_ID" = $1`,
    [projectId, req.accountId],
  );
  if (!row) throw new HttpError(404, 'Project details not found.');

  const isClient = row.ClientAccount_ID === req.accountId;
  const isProjectCreator = row.CreatedBy_ID === req.accountId;
  if (!isClient && !isProjectCreator && !row.isAssigned) {
    throw new HttpError(403, 'You do not have access to this project.');
  }

  req.project = {
    id: projectId,
    status: row.ProjectStatus,
    clientId: row.Client_ID,
    isClient,
    isProjectCreator,
  };
  next();
}

function clientOnly(req, res, next) {
  if (!req.project.isClient) throw new HttpError(403, 'Only the client can do this.');
  next();
}

function designerOnly(req, res, next) {
  if (req.project.isClient) throw new HttpError(403, 'Clients cannot edit the project.');
  next();
}

// GET /api/projects/:id  -> everything Project.php showed
projectRouter.get('/', async (req, res) => {
  const { id: projectId, isClient, isProjectCreator } = req.project;

  const project = await one(
    `SELECT p.*, u."FirstName" AS "ClientFirst", u."LastName" AS "ClientLast", u."Email" AS "ClientEmail"
     FROM project p
     LEFT JOIN client c ON p."Client_ID" = c."Client_ID"
     LEFT JOIN useraccount u ON c."Account_ID" = u."Account_ID"
     WHERE p."Project_ID" = $1`,
    [projectId],
  );

  const rooms = await query(
     `SELECT r.*, rc."FirstName" AS "ContractorFirst", rc."LastName" AS "ContractorLast",
            rc."Email" AS "ContractorEmail"
     FROM room r
     LEFT JOIN LATERAL (
       SELECT u."FirstName", u."LastName", u."Email"
       FROM roomcontractor x
       JOIN useraccount u ON x."Contractor_ID" = u."Account_ID"
       WHERE x."Room_ID" = r."Room_ID"
       ORDER BY x."RoomContractor_ID" DESC
       LIMIT 1
     ) rc ON true
     WHERE r."Project_ID" = $1
     ORDER BY r."RoomName" ASC`,
    [projectId],
  );

  const furnishings = await query(
    `SELECT rf.*, fi."ItemName", fi."ItemPrice"
     FROM roomfurnishings rf
     JOIN furnishinginventory fi ON rf."Item_ID" = fi."Item_ID"
     JOIN room r ON rf."Room_ID" = r."Room_ID"
     WHERE r."Project_ID" = $1
     ORDER BY rf."RoomFurnishing_ID"`,
    [projectId],
  );
  for (const room of rooms) {
    room.furnishings = furnishings.filter((f) => f.Room_ID === room.Room_ID);
  }

  const milestones = await query(
    `SELECT * FROM milestone WHERE "Project_ID" = $1 ORDER BY "StartDate" ASC, "Milestone_ID" ASC`,
    [projectId],
  );
  const tasks = await query(
    `SELECT t.*, r."RoomName"
     FROM task t
     JOIN milestone m ON t."Milestone_ID" = m."Milestone_ID"
     LEFT JOIN room r ON t."Room_ID" = r."Room_ID"
     WHERE m."Project_ID" = $1
     ORDER BY t."StartDate" ASC, t."Task_ID" ASC`,
    [projectId],
  );
  for (const milestone of milestones) {
    milestone.tasks = tasks.filter((t) => t.Milestone_ID === milestone.Milestone_ID);
  }

  // Dropdown data for the designer's modals (clients never see these)
  let contractors = [];
  let inventory = [];
  if (!isClient) {
    contractors = await query(
      `SELECT "Account_ID", "Email" FROM useraccount ORDER BY lower("Email") ASC`,
    );
    inventory = await query(
      `SELECT "Item_ID", "ItemName", "ItemPrice" FROM furnishinginventory ORDER BY "ItemName" ASC`,
    );
  }

  res.json({ project, rooms, milestones, contractors, inventory, isClient, isProjectCreator });
});

// POST /api/projects/:id/proposal  { action: 'accept' | 'decline' }   (client only)
projectRouter.post('/proposal', clientOnly, async (req, res) => {
  const action = req.body.action;
  if (!['accept', 'decline'].includes(action)) throw new HttpError(400, 'Unknown action.');
  if (req.project.status !== 'Pending') throw new HttpError(409, 'This proposal was already answered.');

  const newStatus = action === 'accept' ? 'Approved' : 'Rejected';
  await query(
    `UPDATE project SET "ProjectStatus" = $1 WHERE "Project_ID" = $2 AND "Client_ID" = $3`,
    [newStatus, req.project.id, req.project.clientId],
  );
  res.json({ ok: true, status: newStatus });
});

// POST /api/projects/:id/milestones/:milestoneId/review  { action: 'approve' | 'reject', feedback }  (client only)
projectRouter.post('/milestones/:milestoneId/review', clientOnly, async (req, res) => {
  const milestoneId = toId(req.params.milestoneId);
  const action = req.body.action;
  const feedback = text(req.body.feedback) || null;
  if (!milestoneId || !['approve', 'reject'].includes(action)) throw new HttpError(400, 'Invalid request.');

  const milestone = await one(
    `SELECT m."Milestone_ID", m."MilestoneStatus",
            COUNT(t."Task_ID") AS "taskCount",
            COUNT(t."Task_ID") FILTER (WHERE t."TaskStatus" = 'Completed') AS "doneCount"
     FROM milestone m
     LEFT JOIN task t ON t."Milestone_ID" = m."Milestone_ID"
     WHERE m."Milestone_ID" = $1 AND m."Project_ID" = $2
     GROUP BY m."Milestone_ID"`,
    [milestoneId, req.project.id],
  );
  if (!milestone) throw new HttpError(404, 'Milestone not found in this project.');
  if (milestone.MilestoneStatus === 'Completed') throw new HttpError(409, 'This milestone is already completed.');
  if (milestone.taskCount === 0 || milestone.doneCount !== milestone.taskCount) {
    throw new HttpError(409, 'Milestone cannot be reviewed yet because some tasks are still in progress.');
  }

  await withTransaction(async (db) => {
    if (action === 'approve') {
      await db.query(
        `UPDATE milestone
         SET "MilestoneStatus" = 'Completed', "Feedback" = $1,
             "ApprovalStatus" = 'Approved', "ApprovalDate" = CURRENT_DATE
         WHERE "Milestone_ID" = $2`,
        [feedback, milestoneId],
      );
    } else {
      // Rejecting sends the milestone and all its tasks back to "In Progress"
      await db.query(
        `UPDATE milestone
         SET "MilestoneStatus" = 'In Progress', "Feedback" = $1, "ApprovalStatus" = 'Rejected'
         WHERE "Milestone_ID" = $2`,
        [feedback, milestoneId],
      );
      await db.query(`UPDATE task SET "TaskStatus" = 'In Progress' WHERE "Milestone_ID" = $1`, [milestoneId]);
    }
  });

  res.json({ ok: true });
});

// POST /api/projects/:id/rooms  { roomName, contractorId, laborCost }
projectRouter.post('/rooms', designerOnly, async (req, res) => {
  const roomName = text(req.body.roomName);
  const contractorId = toId(req.body.contractorId);
  const laborCost = toMoney(req.body.laborCost);
  if (!roomName) throw new HttpError(400, 'Room name is required.');

  const room = await withTransaction(async (db) => {
    const { rows } = await db.query(
      `INSERT INTO room ("Project_ID", "RoomName", "RoomCost", "RoomStatus")
       VALUES ($1, $2, $3, 'In Progress') RETURNING "Room_ID"`,
      [req.project.id, roomName, laborCost],
    );
    const newRoomId = rows[0].Room_ID;

    if (contractorId) {
      await db.query(
        `INSERT INTO roomcontractor ("Room_ID", "Contractor_ID", "AssignedDate", "ContractorStatus")
         VALUES ($1, $2, CURRENT_DATE, 'Assigned')`,
        [newRoomId, contractorId],
      );
    }
    return rows[0];
  });

  res.status(201).json({ room });
});

// DELETE /api/projects/:id/rooms/:roomId
projectRouter.delete('/rooms/:roomId', designerOnly, async (req, res) => {
  const roomId = toId(req.params.roomId);
  const room = roomId && (await one(
    `SELECT "Room_ID" FROM room WHERE "Room_ID" = $1 AND "Project_ID" = $2`,
    [roomId, req.project.id],
  ));
  if (!room) throw new HttpError(404, 'Room not found in this project.');

  await withTransaction(async (db) => {
    await db.query(`DELETE FROM roomcontractor WHERE "Room_ID" = $1`, [roomId]);
    await db.query(`DELETE FROM roomfurnishings WHERE "Room_ID" = $1`, [roomId]);
    await db.query(`UPDATE task SET "Room_ID" = NULL WHERE "Room_ID" = $1`, [roomId]);
    await db.query(`DELETE FROM room WHERE "Room_ID" = $1 AND "Project_ID" = $2`, [roomId, req.project.id]);
  });

  res.json({ ok: true });
});

// POST /api/projects/:id/rooms/:roomId/furnishings  { existingItemId } or { itemName, itemPrice } + quantity
projectRouter.post('/rooms/:roomId/furnishings', designerOnly, async (req, res) => {
  const roomId = toId(req.params.roomId);
  const existingItemId = toId(req.body.existingItemId);
  const itemName = text(req.body.itemName);
  const itemPrice = toMoney(req.body.itemPrice);
  const quantity = toId(req.body.quantity);

  if (!quantity) throw new HttpError(400, 'Quantity must be at least 1.');
  const room = roomId && (await one(
    `SELECT "Room_ID" FROM room WHERE "Room_ID" = $1 AND "Project_ID" = $2`,
    [roomId, req.project.id],
  ));
  if (!room) throw new HttpError(404, 'Room not found in this project.');

  if (existingItemId) {
    await query(
      `INSERT INTO roomfurnishings ("Room_ID", "Item_ID", "ItemQuantity") VALUES ($1, $2, $3)`,
      [roomId, existingItemId, quantity],
    );
  } else {
    if (!itemName || itemPrice === null || itemPrice < 0) {
      throw new HttpError(400, 'Enter an item name and a price, or pick an existing item.');
    }
    // New custom item: add it to the inventory first, then to the room
    await withTransaction(async (db) => {
      const { rows } = await db.query(
        `INSERT INTO furnishinginventory ("ItemName", "ItemPrice") VALUES ($1, $2) RETURNING "Item_ID"`,
        [itemName, itemPrice],
      );
      await db.query(
        `INSERT INTO roomfurnishings ("Room_ID", "Item_ID", "ItemQuantity") VALUES ($1, $2, $3)`,
        [roomId, rows[0].Item_ID, quantity],
      );
    });
  }

  res.status(201).json({ ok: true });
});

// Checks that a roomfurnishings row belongs to this project
async function assertFurnishingInProject(roomFurnishingId, projectId) {
  const row = roomFurnishingId && (await one(
    `SELECT rf."RoomFurnishing_ID"
     FROM roomfurnishings rf
     JOIN room r ON rf."Room_ID" = r."Room_ID"
     WHERE rf."RoomFurnishing_ID" = $1 AND r."Project_ID" = $2`,
    [roomFurnishingId, projectId],
  ));
  if (!row) throw new HttpError(404, 'Furnishing not found in this project.');
}

// PUT /api/projects/:id/furnishings/:furnishingId  { itemId, quantity }
projectRouter.put('/furnishings/:furnishingId', designerOnly, async (req, res) => {
  const roomFurnishingId = toId(req.params.furnishingId);
  const itemId = toId(req.body.itemId);
  const quantity = toId(req.body.quantity);
  if (!itemId || !quantity) throw new HttpError(400, 'Pick an item and a quantity of at least 1.');

  await assertFurnishingInProject(roomFurnishingId, req.project.id);
  await query(
    `UPDATE roomfurnishings SET "Item_ID" = $1, "ItemQuantity" = $2 WHERE "RoomFurnishing_ID" = $3`,
    [itemId, quantity, roomFurnishingId],
  );
  res.json({ ok: true });
});

// DELETE /api/projects/:id/furnishings/:furnishingId
projectRouter.delete('/furnishings/:furnishingId', designerOnly, async (req, res) => {
  const roomFurnishingId = toId(req.params.furnishingId);
  await assertFurnishingInProject(roomFurnishingId, req.project.id);
  await query(`DELETE FROM roomfurnishings WHERE "RoomFurnishing_ID" = $1`, [roomFurnishingId]);
  res.json({ ok: true });
});

// POST /api/projects/:id/milestones  { milestoneName, startDate, dueDate, tasks: [{ name, roomId, priority, dueDate }] }
projectRouter.post('/milestones', designerOnly, async (req, res) => {
  const milestoneName = text(req.body.milestoneName);
  const { startDate, dueDate } = req.body;
  const tasks = Array.isArray(req.body.tasks) ? req.body.tasks : [];

  if (!milestoneName || !isDate(startDate) || !isDate(dueDate)) {
    throw new HttpError(400, 'Milestone name, start date and due date are required.');
  }

  const projectRooms = await query(`SELECT "Room_ID" FROM room WHERE "Project_ID" = $1`, [req.project.id]);
  const roomIds = new Set(projectRooms.map((r) => r.Room_ID));

  const cleanTasks = tasks
    .map((t) => ({
      name: text(t?.name),
      roomId: toId(t?.roomId),
      priority: PRIORITIES.includes(t?.priority) ? t.priority : 'Medium',
      dueDate: isDate(t?.dueDate) ? t.dueDate : dueDate,
    }))
    .filter((t) => t.name);

  for (const t of cleanTasks) {
    if (!t.roomId || !roomIds.has(t.roomId)) {
      throw new HttpError(400, `Task "${t.name}" needs a room from this project.`);
    }
  }

  const milestone = await withTransaction(async (db) => {
    const { rows } = await db.query(
      `INSERT INTO milestone ("Project_ID", "MilestoneName", "StartDate", "DueDate", "MilestoneStatus", "ApprovalStatus")
       VALUES ($1, $2, $3, $4, 'In Progress', 'Pending') RETURNING "Milestone_ID"`,
      [req.project.id, milestoneName, startDate, dueDate],
    );
    const newMilestoneId = rows[0].Milestone_ID;

    for (const t of cleanTasks) {
      await db.query(
        `INSERT INTO task ("Milestone_ID", "Room_ID", "TaskName", "StartDate", "DueDate", "TaskStatus", "PriorityLabel")
         VALUES ($1, $2, $3, $4, $5, 'Pending', $6)`,
        [newMilestoneId, t.roomId, t.name, startDate, t.dueDate, t.priority],
      );
    }
    return rows[0];
  });

  res.status(201).json({ milestone });
});

// PATCH /api/projects/:id/tasks/:taskId  { status }
projectRouter.patch('/tasks/:taskId', designerOnly, async (req, res) => {
  const taskId = toId(req.params.taskId);
  const status = text(req.body.status);
  if (!taskId || !TASK_STATUSES.includes(status)) throw new HttpError(400, 'Invalid task status.');

  const task = await one(
    `SELECT t."Task_ID", m."MilestoneStatus"
     FROM task t
     JOIN milestone m ON t."Milestone_ID" = m."Milestone_ID"
     WHERE t."Task_ID" = $1 AND m."Project_ID" = $2`,
    [taskId, req.project.id],
  );
  if (!task) throw new HttpError(404, 'Task not found in this project.');
  if (task.MilestoneStatus === 'Completed') {
    throw new HttpError(409, 'This milestone is already approved, so its tasks are locked.');
  }

  await query(`UPDATE task SET "TaskStatus" = $1 WHERE "Task_ID" = $2`, [status, taskId]);
  res.json({ ok: true });
});

export default router;
